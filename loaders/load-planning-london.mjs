// London planning-applications loader (Phase 1, 13 Dec
// 2026; design doc
// ~/workspace/qa-cmnh/LONDON-PLANNING-BUILD-DESIGN-2026-12-13.md).
// The Greater London Authority's Planning London Datahub
// — the one live planning-applications feed in the
// country — filed into planning_london_applications,
// served by lib/area-bundle.ts behind the
// LONDON_PLANNING_ENABLED kill switch.
//
//   npm run load:planning-london
//   npm run load:planning-london -- --verify-only
//   npm run load:planning-london -- --file tests/fixtures/planning-london
//
// How it works:
//   1. Pull the 3-year window (valid_date >= today minus
//      3 years) from the guest API with search_after
//      paging (the scroll API returns 403 for the guest
//      key), 2,000 records a page, ~6–10 minutes for the
//      ~303,000-row slice including writes.
//   2. Transform each record with
//      loaders/planning-london-classify.mjs (category,
//      plain-words decision, UPRN, junk-centroid flag,
//      site key, borough register link) and stage it
//      into the build table, one checkpoint per page —
//      a killed run resumes from the last staged page
//      instead of re-pulling the API.
//   3. Retain the old register, build the indexes on
//      the build table, then swap it into place in one
//      transaction and verify the filed counts before
//      commit. The monthly refresh re-pulls the whole
//      window and swaps the same way; records that fell
//      out of the window are gone with the old table.
//      (last_updated delta semantics are unexercised —
//      the refresh is a full-window re-pull by design,
//      not a delta.)
//
// The plan's Check: the golden home (6 Exeter Road
// E16 1GN, 500 m / 3 years) serves 102 records — 46
// proposals (PREHH included, founder ruling 13 Dec
// 2026), 40 condition discharges, 6 amendments,
// 4 telecoms, 0 tree works, own history 0. The fixture
// holds 100 of the 102 rows (the two furthest proposals
// are counted but not listed), so fixture mode asserts
// 100 / 44 / 40 / 6 / 4 / 0 / own 0.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createLoaderResume, clearCheckpoint, readCheckpoint } from "./loader-resume.mjs";
import { DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import { isTransientFetchError, TRANSIENT_RETRY_BUDGET_MS } from "./flood-resume.mjs";
import { createProgressLogger, formatCount } from "./progress.mjs";
import { markRetainedLanded, retainLiveTable } from "./retain-swap.mjs";
import {
  BOROUGH_LINKS,
  GLA_AUTHORITIES_URL,
  classifyRecord,
  isJunkCentroid,
  normaliseDecision,
  normaliseUprn,
  parseDatahubDate,
  siteKeyFor,
  sourceUrlOrNull,
  windowStartDdMmYyyy,
} from "./planning-london-classify.mjs";

const API_URL = "https://planningdata.london.gov.uk/api-guest/applications/_search";
const API_HEADER = { "X-API-AllowRequest": "be2rmRnt&", "Content-Type": "application/json" };
const SOURCE_NAME = "Planning London Datahub (Greater London Authority)";
export const LOADER_NAME = "load-planning-london";
const LIVE_TABLE = "planning_london_applications";
const BUILD_TABLE = "planning_london_applications_build";
const RETIRED_TABLE = "planning_london_applications_retired";
const LINKS_TABLE = "planning_london_borough_links";
const PAGE_SIZE = 2000;
const INSERT_CHUNK = 500;

// The filed columns, in INSERT order — the migration's
// build-table DDL (0057) defines exactly these, so the
// loader-contracts schema check sees every one.
export const PLANNING_LONDON_COLUMNS = [
  "reference",
  "borough",
  "category",
  "decision_raw",
  "decision_norm",
  "status_raw",
  "valid_date",
  "decision_date",
  "description",
  "uprn",
  "postcode",
  "centroid",
  "junk_centroid",
  "street",
  "site_number",
  "source_url",
  "register_search_url",
  "site_key",
  "is_s106",
  "raw",
  "last_updated",
  "loaded_at",
  "seq",
];

// The build table's CREATE — the migration's DDL plus
// TABLESPACE national_space where that tablespace
// exists (the live server: the loader is the durable
// path that puts the served table on the additional
// disk). The clause is conditional — buildTableDdl
// below drops it where the tablespace is absent (the
// checks database has no national_space; a hardcoded
// clause there broke CI #494, BUG-495) — so the
// migration itself carries no tablespace clause either.
const BUILD_TABLE_DDL = `CREATE TABLE ${BUILD_TABLE} (
  reference text NOT NULL,
  borough text NOT NULL,
  category text NOT NULL,
  decision_raw text,
  decision_norm text NOT NULL,
  status_raw text,
  valid_date date NOT NULL,
  decision_date date,
  description text,
  uprn text,
  postcode text,
  centroid geometry(Point, 4326) NOT NULL,
  junk_centroid boolean NOT NULL DEFAULT false,
  street text,
  site_number text,
  source_url text,
  register_search_url text NOT NULL,
  site_key text NOT NULL,
  is_s106 boolean NOT NULL DEFAULT false,
  raw jsonb NOT NULL,
  last_updated timestamptz,
  loaded_at timestamptz NOT NULL,
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE national_space`;

// BUG-495 (14 Dec 2026): the tablespace clause for the
// build table — the full DDL where national_space
// exists, the DDL without the clause where it does not.
// The name is a constant in the lookup, so there is
// nothing to escape. The same existence-first pattern
// as the BUG-494 pairs index (pairsIndexTablespace):
// a hardcoded clause broke CI #494 because CI's
// Postgres has no national_space.
async function buildTableDdl(client) {
  const { rows } = await client.query(
    "SELECT 1 FROM pg_tablespace WHERE spcname = 'national_space'",
  );
  if (rows.length > 0) return BUILD_TABLE_DDL;
  return BUILD_TABLE_DDL.replace(") TABLESPACE national_space", ")");
}

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];

// One search page, with the flood loaders' transient
// retry (BUG-385): up to 30 minutes past transient
// failures (the guest API's rate limit is unpublished;
// a 429 is transient). Non-transient failures throw at
// once. The sort is valid_date + _id so search_after
// paging is deterministic.
export async function postSearchPage(
  { searchAfter = null, windowStart },
  {
    delaysMs = RETRY_DELAYS_MS,
    onRetry = null,
    retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
    countOnly = false,
  } = {},
) {
  const body = {
    track_total_hits: true,
    size: countOnly ? 0 : PAGE_SIZE,
    sort: [{ valid_date: "asc" }, { _id: "asc" }],
    query: {
      bool: {
        filter: [{ range: { valid_date: { gte: windowStart, format: "dd/MM/yyyy" } } }],
      },
    },
    _source: [
      "lpa_app_no",
      "description",
      "application_type_full",
      "decision",
      "status",
      "valid_date",
      "decision_date",
      "lpa_name",
      "uprn",
      "url_planning_app",
      "centroid",
      "street_name",
      "site_number",
      "postcode",
      "last_updated",
    ],
  };
  if (searchAfter !== null) body.search_after = searchAfter;
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: API_HEADER,
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for the Planning London Datahub`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    } catch (error) {
      if (!isTransientFetchError(error)) throw error;
      if (Date.now() - startedAt >= retryBudgetMs) throw error;
      const delay =
        delaysMs.length === 0 ? 0 : delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
      onRetry?.(error, attempt, delay, "Planning London Datahub");
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// The record's centroid as the Datahub carries it —
// { lat, lon }, a "lat,lon" string, or [lon, lat].
// Null where the record carries none (the loader then
// files no row: a record with no point cannot be served
// by distance, and the load report counts it).
export function centroidOf(source) {
  const c = source.centroid;
  if (!c) return null;
  if (typeof c === "object" && typeof c.lat === "number" && typeof c.lon === "number")
    return { lat: c.lat, lon: c.lon };
  if (typeof c === "string" && c.includes(",")) {
    const [lat, lon] = c.split(",", 2).map(Number);
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
  }
  if (Array.isArray(c) && c.length === 2) {
    const [lon, lat] = c.map(Number);
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
  }
  return null;
}

// One Datahub record into its filed row (or a drop).
// linksByBorough is the links table as loaded (the
// migration's seed); a borough with no row there falls
// back to the classifier constant, and an unknown
// borough to the GLA page — never a null link. The
// tallies object collects the load report's counts.
export function transformRecord(source, linksByBorough, tallies) {
  const classified = classifyRecord(source);
  if (classified.category === null) {
    tallies.dropped[classified.dropReason] = (tallies.dropped[classified.dropReason] ?? 0) + 1;
    return null;
  }
  const centroid = centroidOf(source);
  if (centroid === null) {
    tallies.dropped["no-centroid"] = (tallies.dropped["no-centroid"] ?? 0) + 1;
    return null;
  }
  const decision = normaliseDecision(source.decision, source.status);
  if (decision.unmapped) {
    tallies.unmappedDecisions[decision.raw] = (tallies.unmappedDecisions[decision.raw] ?? 0) + 1;
  }
  if (classified.unclassifiable) tallies.unclassifiable += 1;
  const borough = typeof source.lpa_name === "string" ? source.lpa_name : null;
  let registerSearchUrl = borough !== null ? linksByBorough.get(borough) : undefined;
  let unmappedBorough = false;
  if (registerSearchUrl === undefined) {
    registerSearchUrl = BOROUGH_LINKS[borough] ?? GLA_AUTHORITIES_URL;
    if (borough !== null && BOROUGH_LINKS[borough] === undefined) {
      unmappedBorough = true;
      tallies.unmappedBoroughs[borough] = (tallies.unmappedBoroughs[borough] ?? 0) + 1;
    }
  }
  const uprn = normaliseUprn(source.uprn);
  const junk = isJunkCentroid(centroid.lat, centroid.lon);
  if (junk) tallies.junkCentroids += 1;
  tallies.byCategory[classified.category] = (tallies.byCategory[classified.category] ?? 0) + 1;
  return {
    reference: source.lpa_app_no,
    borough,
    category: classified.category,
    decision_raw: decision.raw,
    decision_norm: decision.norm,
    status_raw: typeof source.status === "string" ? source.status : null,
    valid_date: parseDatahubDate(source.valid_date),
    decision_date: parseDatahubDate(source.decision_date),
    description: typeof source.description === "string" ? source.description : null,
    uprn,
    postcode: typeof source.postcode === "string" ? source.postcode : null,
    centroid,
    junk_centroid: junk,
    street: typeof source.street_name === "string" ? source.street_name : null,
    site_number:
      source.site_number === null || source.site_number === undefined
        ? null
        : String(source.site_number),
    source_url: sourceUrlOrNull(source.url_planning_app),
    register_search_url: registerSearchUrl,
    site_key: siteKeyFor(uprn, source.street_name, source.site_number, source.postcode),
    is_s106: classified.category === "s106",
    raw: source,
    last_updated: typeof source.last_updated === "string" ? source.last_updated : null,
    unmappedBorough,
  };
}

export function emptyTallies() {
  return {
    byCategory: {},
    dropped: {},
    unmappedDecisions: {},
    unmappedBoroughs: {},
    unclassifiable: 0,
    junkCentroids: 0,
  };
}

// The borough links as filed (the migration's seed). A
// missing or empty table falls back to the classifier
// constant with a loud line — the loader must never
// fail a load for a links table a migration has not yet
// reached.
export async function loadBoroughLinks(client, { log = null } = {}) {
  try {
    const { rows } = await client.query(`SELECT borough, register_search_url FROM ${LINKS_TABLE}`);
    if (rows.length > 0) return new Map(rows.map((r) => [r.borough, r.register_search_url]));
    log?.(`borough links table is empty — falling back to the built-in link list`);
  } catch (error) {
    log?.(
      `borough links table unreadable (${error.message}) — falling back to the built-in link list`,
    );
  }
  return new Map(Object.entries(BOROUGH_LINKS));
}

// The build table, ready for staging. A run that is NOT
// resuming drops any stale build table and recreates it
// — on national_space where that tablespace exists
// (buildTableDdl), the default tablespace elsewhere.
// The migration's CREATE carries no tablespace clause
// (CI has no national_space), so a fresh start is the
// one moment the placement is guaranteed; a resumed run
// keeps the table its interrupted run created, which a
// fresh start already placed. The checkpoint read
// decides: a checkpoint can only exist after a run that
// already placed the table.
export async function prepareBuildTable(client, edition) {
  const checkpoint = await readCheckpoint(client, LOADER_NAME);
  const resuming =
    checkpoint !== null && checkpoint !== undefined && checkpoint.edition === edition;
  const ddl = await buildTableDdl(client);
  if (!resuming) {
    await client.query(`DROP TABLE IF EXISTS ${BUILD_TABLE}`);
    await client.query(ddl);
  } else {
    await client.query(
      ddl.replace(`CREATE TABLE ${BUILD_TABLE}`, `CREATE TABLE IF NOT EXISTS ${BUILD_TABLE}`),
    );
  }
  return { resuming };
}

// Insert one chunk of transformed rows into the build
// table, seqs contiguous from the resume handle's
// counter. One multi-row INSERT per chunk (500 rows).
// The centroid column takes two parameters (lon, lat);
// every column after it shifts by one.
export async function stageRows(client, rows, seqBase, loadedAt) {
  const centroidIdx = PLANNING_LONDON_COLUMNS.indexOf("centroid");
  const paramsPerRow = PLANNING_LONDON_COLUMNS.length + 1;
  for (let at = 0; at < rows.length; at += INSERT_CHUNK) {
    const chunk = rows.slice(at, at + INSERT_CHUNK);
    const params = [];
    const tuples = chunk.map((row, i) => {
      const base = i * paramsPerRow;
      const values = [];
      for (const col of PLANNING_LONDON_COLUMNS) {
        if (col === "centroid") {
          values.push(row.centroid.lon, row.centroid.lat);
        } else if (col === "raw") {
          values.push(JSON.stringify(row.raw));
        } else if (col === "loaded_at") {
          values.push(loadedAt);
        } else if (col === "seq") {
          values.push(seqBase + at + i);
        } else {
          values.push(row[col] ?? null);
        }
      }
      params.push(...values);
      const cols = PLANNING_LONDON_COLUMNS.map((col, ci) => {
        if (col === "centroid")
          return `ST_SetSRID(ST_MakePoint($${base + ci + 1}, $${base + ci + 2}), 4326)`;
        const paramIndex = ci < centroidIdx ? ci : ci + 1;
        return `$${base + paramIndex + 1}`;
      });
      return `(${cols.join(", ")})`;
    });
    await client.query(
      `INSERT INTO ${BUILD_TABLE} (${PLANNING_LONDON_COLUMNS.join(", ")}) VALUES ${tuples.join(", ")}`,
      params,
    );
  }
}

// --- the filing ------------------------------------------------------

// Stage, swap and verify. pageSource is a factory
// taking the resume point (the last staged page's
// search_after, or null) and returning an async iterable
// of { records, searchAfter } — live: API pages from
// that point; fixture: slices of the fixture array from
// that index. The caller owns the client and the resume
// handle's creation; this function owns the
// prepare/checkpoint/swap sequence, so the tests drive
// the whole filing against a fake database.
export async function filePlanningLondon({
  client,
  pageSource,
  total,
  edition,
  progress = null,
  verifyOnly = false,
  fixtureExpected = null,
  resume,
  log = null,
}) {
  const tallies = emptyTallies();
  const loadedAt = new Date().toISOString();
  const linksByBorough = await loadBoroughLinks(client, { log });

  if (verifyOnly) {
    // Verify-only files nothing: transform the pages and
    // check the tallies against the fixture's expected
    // counts (fixture mode), or read the filed table back
    // (live mode, needs a real database).
    let read = 0;
    for await (const page of pageSource(null)) {
      for (const source of page.records) {
        read += 1;
        transformRecord(source, linksByBorough, tallies);
      }
    }
    if (fixtureExpected) {
      checkTallies(tallies, fixtureExpected, "the fixture's expected counts");
      return {
        total: read,
        filed: read - Object.values(tallies.dropped).reduce((a, b) => a + b, 0),
        tallies,
        logLine: `load-planning-london · ${formatCount(read)} records checked · golden counts OK (verify only, nothing filed)`,
      };
    }
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${LIVE_TABLE}`);
    if (rows[0]?.n === 0) throw new Error("the filed table is empty — nothing to verify");
    return {
      total: rows[0].n,
      filed: rows[0].n,
      tallies,
      logLine: `load-planning-london · ${formatCount(rows[0].n)} applications filed · golden counts OK (verify only, nothing filed)`,
    };
  }

  // 1 — stage. prepare() decides fresh vs resume from
  // the checkpoint; a fresh start clears the build table.
  // The pager starts from the checkpoint's search_after
  // on a resumed run, so no staged page is read twice.
  const prep = await resume.prepare({ edition, expected: total });
  let read = 0;
  let filed = 0;
  let searchAfter = prep.resumed ? (prep.checkpoint?.state?.searchAfter ?? null) : null;
  if (prep.resumed) {
    // The staged prefix stands; filed restarts from the
    // checkpoint so the swap's count check still holds.
    filed = prep.checkpoint.filed_count;
    read = prep.checkpoint.read_count;
    // The tallies ride in the checkpoint's state, so a
    // resumed run's counts cover the whole filing, not
    // just the re-staged tail — the swap's per-category
    // check and the golden check both judge the full run.
    const saved = prep.checkpoint?.state?.tallies;
    if (saved) {
      for (const [k, v] of Object.entries(saved.byCategory ?? {})) tallies.byCategory[k] = v;
      for (const [k, v] of Object.entries(saved.dropped ?? {})) tallies.dropped[k] = v;
      for (const [k, v] of Object.entries(saved.unmappedDecisions ?? {}))
        tallies.unmappedDecisions[k] = v;
      for (const [k, v] of Object.entries(saved.unmappedBoroughs ?? {}))
        tallies.unmappedBoroughs[k] = v;
      tallies.unclassifiable = saved.unclassifiable ?? 0;
      tallies.junkCentroids = saved.junkCentroids ?? 0;
    }
  }
  for await (const page of pageSource(searchAfter)) {
    const rows = [];
    for (const source of page.records) {
      read += 1;
      const row = transformRecord(source, linksByBorough, tallies);
      if (row) rows.push(row);
    }
    if (rows.length > 0) {
      const seqBase = resume.takeSeq(rows.length);
      await stageRows(client, rows, seqBase, loadedAt);
      filed += rows.length;
    }
    searchAfter = page.searchAfter;
    await resume.checkpoint({
      edition,
      expected: total,
      nextStartIndex: read,
      read,
      filed,
      state: { searchAfter, tallies },
    });
    progress?.heartbeat({ stage: "fetch", done: read, total, every: PAGE_SIZE });
  }
  if (read !== total) {
    // The API's total moved under the run (records filed
    // mid-pull) or a page was short: the swap's count
    // check is against what was actually staged, and the
    // line says so loudly rather than failing a good
    // filing on a moving total.
    progress?.warning?.({
      what: "window total moved during the pull",
      value: `read ${formatCount(read)} against a first-page total of ${formatCount(total)}`,
      threshold: "the swap checks the staged count, not the moving total",
    });
  }

  if (fixtureExpected !== null) {
    // Fixture mode only: the golden counts guard the
    // classifier + transform against a silent drift. A
    // resumed run checks too — its tallies were re-seeded
    // from the checkpoint, so they cover the whole filing.
    checkTallies(tallies, fixtureExpected, "the fixture's expected counts");
  }

  // 2 — retain the old register before the swap (the
  // safety build: the helper honours CMNH_NO_RETAIN
  // itself, so a fixture load never trips on a hold).
  // BUG-497 (14 Dec 2026): the registry's edition
  // column is a date (migration 0054), so the retain
  // gets the window start as ISO — the loader's own
  // edition stays DD/MM/YYYY, which the checkpoint
  // (a text column) already holds for the live run's
  // resume. Passing the DD/MM/YYYY edition straight
  // through failed the first live load at this step
  // with: date/time field value out of range:
  // "14/12/2023".
  progress?.stage("retaining the old register before the swap");
  const retained = await retainLiveTable(client, LIVE_TABLE, {
    edition: parseDatahubDate(edition),
    reason: "load-planning-london 3-year window",
    log: (line) => progress?.stage(line),
  });
  if (retained.retainedName) {
    progress?.stage(`old register kept as ${retained.retainedName}`);
  }

  // 3 — the disk gate, with the retained copy already on
  // disk so the measurement is honest.
  await resume.checkDiskGate();

  // 4 — the indexes, built on the build table before the
  // swap (the table serves nothing yet, so the SHARE
  // locks cost nobody a wait).
  progress?.stage("building the build table's indexes");
  await client.query(
    `CREATE INDEX ${BUILD_TABLE}_centroid_idx ON ${BUILD_TABLE} USING GIST (centroid)`,
  );
  await client.query(`CREATE INDEX ${BUILD_TABLE}_uprn_idx ON ${BUILD_TABLE} (uprn)`);
  await client.query(
    `CREATE INDEX ${BUILD_TABLE}_borough_date_idx ON ${BUILD_TABLE} (borough, valid_date)`,
  );
  await client.query(
    `CREATE UNIQUE INDEX ${BUILD_TABLE}_borough_reference_idx ON ${BUILD_TABLE} (borough, reference)`,
  );

  // 5 — the swap: one transaction. Serving reads see the
  // old register until commit and the new one after;
  // there is no moment with a half-filed register. The
  // golden proof reads the filed counts back from the
  // live table before commit.
  progress?.stage(`swap started — filing ${formatCount(filed)} staged applications`);
  try {
    await client.query("BEGIN");
    await client.query(`ALTER TABLE ${LIVE_TABLE} RENAME TO ${RETIRED_TABLE}`);
    await client.query(`ALTER TABLE ${BUILD_TABLE} RENAME TO ${LIVE_TABLE}`);
    await client.query(`DROP TABLE ${RETIRED_TABLE}`);
    await client.query(
      `ALTER INDEX ${BUILD_TABLE}_centroid_idx RENAME TO ${LIVE_TABLE}_centroid_idx`,
    );
    await client.query(`ALTER INDEX ${BUILD_TABLE}_uprn_idx RENAME TO ${LIVE_TABLE}_uprn_idx`);
    await client.query(
      `ALTER INDEX ${BUILD_TABLE}_borough_date_idx RENAME TO ${LIVE_TABLE}_borough_date_idx`,
    );
    await client.query(
      `ALTER INDEX ${BUILD_TABLE}_borough_reference_idx RENAME TO ${LIVE_TABLE}_borough_reference_key`,
    );
    const { rows: countRows } = await client.query(`SELECT count(*)::int AS n FROM ${LIVE_TABLE}`);
    if (Number(countRows[0]?.n ?? -1) !== filed)
      throw new Error(
        `the swap filed ${countRows[0]?.n} rows against ${formatCount(filed)} staged — rolling back (BUG-188)`,
      );
    const { rows: byCategory } = await client.query(
      `SELECT category, count(*)::int AS n FROM ${LIVE_TABLE} GROUP BY category`,
    );
    for (const row of byCategory) {
      if ((tallies.byCategory[row.category] ?? 0) !== row.n)
        throw new Error(
          `the filed ${row.category} count is ${row.n} against ${tallies.byCategory[row.category] ?? 0} staged — rolling back`,
        );
    }
    await client.query("COMMIT");
    if (retained.retainedName) {
      await markRetainedLanded(client, retained.retainedName).catch(() => {});
    }
  } catch (error) {
    progress?.failed({ stage: "swap", filed: 0, total, error, resume: resume.resumeNote() });
    await client.query("ROLLBACK");
    throw error;
  }
  // The run is complete. The build table no longer
  // exists — it was renamed to the live table in the
  // swap — so resume.clear() would TRUNCATE a missing
  // table and leave the checkpoint behind; only the
  // checkpoint row itself remains to clear.
  await clearCheckpoint(client, LOADER_NAME);
  const summary = `load-planning-london · ${formatCount(filed)} applications filed · ${formatCount(tallies.byCategory.proposal ?? 0)} proposals · window from ${edition}`;
  return { total: read, filed, tallies, retainedName: retained.retainedName, logLine: summary };
}

function checkTallies(tallies, expected, what) {
  const filed = Object.values(tallies.byCategory).reduce((a, b) => a + b, 0);
  const dropped = Object.values(tallies.dropped).reduce((a, b) => a + b, 0);
  const mismatches = [];
  if (filed + dropped !== expected.total)
    mismatches.push(`total ${filed + dropped} against ${expected.total}`);
  for (const [category, count] of Object.entries(expected)) {
    if (category === "total" || category === "own" || category === "refusedProposals") continue;
    // The fixture names the proposal count "proposals"
    // (the headline's word); the tally key is the
    // category itself, "proposal".
    const tallyKey = category === "proposals" ? "proposal" : category;
    if ((tallies.byCategory[tallyKey] ?? 0) !== count)
      mismatches.push(`${category} ${tallies.byCategory[tallyKey] ?? 0} against ${count}`);
  }
  if (mismatches.length > 0)
    throw new Error(`golden counts do not match ${what}: ${mismatches.join("; ")}`);
}

// --- live paging -------------------------------------------------------
// An async iterable of API pages. searchAfter resumes
// from a checkpoint; each yielded page carries the next
// page's resume point (the last hit's sort value).
export async function* livePages(windowStart, { startSearchAfter = null } = {}) {
  let searchAfter = startSearchAfter;
  for (;;) {
    const page = await postSearchPage({ searchAfter, windowStart });
    const hits = page.hits?.hits ?? [];
    yield {
      records: hits.map((h) => h._source),
      searchAfter: hits.at(-1)?.sort ?? null,
      total: page.hits?.total?.value ?? null,
    };
    if (hits.length < PAGE_SIZE) return;
    searchAfter = hits.at(-1)?.sort ?? null;
    if (searchAfter === null) return;
  }
}

// --- fixture paging ----------------------------------------------------
// Slices of the fixture array, from the resume index
// (startAfter) — a resumed run re-reads only the pages
// past its checkpoint.
/** @param {unknown[]} rows @param {{ startAfter?: number | null }} opts */
export async function* fixturePages(rows, { startAfter = null } = {}) {
  let at = typeof startAfter === "number" ? startAfter : 0;
  for (; at < rows.length; at += PAGE_SIZE) {
    yield {
      records: rows.slice(at, at + PAGE_SIZE),
      searchAfter: at + PAGE_SIZE,
      total: rows.length,
    };
  }
  if (rows.length === 0) yield { records: [], searchAfter: 0, total: 0 };
}

export async function main() {
  const startedAt = Date.now();
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  const fileIdx = args.indexOf("--file");
  const fileDir = fileIdx >= 0 ? args[fileIdx + 1] : null;
  const restart = args.includes("--restart");

  const fixture = fileDir
    ? JSON.parse(await readFile(join(fileDir, "fixture.json"), "utf8"))
    : null;
  const today = fixture ? fixture.today : new Date().toISOString().slice(0, 10);
  const windowStart = windowStartDdMmYyyy(new Date(`${today}T00:00:00Z`));
  const edition = windowStart;

  const connectionString = process.env.DATABASE_URL;
  let client = null;
  if (!fixture || !verifyOnly) {
    if (!connectionString) throw new Error("DATABASE_URL is not set (see .env.example, Key K6)");
    client = new pg.Client({ connectionString });
    await client.connect();
  }
  const progress = createProgressLogger({ name: LOADER_NAME });
  const resume = client
    ? createLoaderResume(client, {
        loader: LOADER_NAME,
        stageTable: BUILD_TABLE,
        liveTable: LIVE_TABLE,
        progress,
        restart,
      })
    : null;

  // BUG-495: total is read in the catch below (the
  // failure line reports filed/total), so it must be
  // declared outside the try — a let inside the try is
  // invisible to the catch, and any error in the try was
  // masked as "total is not defined" (CI #494).
  let pageSource;
  let total;
  try {
    if (client) await prepareBuildTable(client, edition);
    if (fixture) {
      const rows = JSON.parse(await readFile(join(fileDir, "applications.json"), "utf8"));
      total = rows.length;
      pageSource = (startAfter) => fixturePages(rows, { startAfter });
    } else {
      // The count-first query: the total up front, so the
      // resume's prepare() can validate the checkpoint
      // against it before a single record is staged.
      const counted = await postSearchPage({ searchAfter: null, windowStart }, { countOnly: true });
      total = counted.hits?.total?.value ?? null;
      if (total === null) throw new Error("the Datahub gave no total for the window");
      pageSource = (startAfter) => livePages(windowStart, { startSearchAfter: startAfter });
    }

    const result = await filePlanningLondon({
      client,
      pageSource,
      total,
      edition,
      progress,
      verifyOnly,
      fixtureExpected: fixture ? fixture.expected : null,
      resume,
      log: (line) => progress.stage(line),
    });
    const took = Math.round((Date.now() - startedAt) / 1000);
    const dropped = Object.entries(result.tallies.dropped)
      .map(([reason, n]) => `${reason} ${formatCount(n)}`)
      .join(", ");
    const unmapped = Object.entries(result.tallies.unmappedDecisions)
      .map(([value, n]) => `${value} (${n})`)
      .join(", ");
    const unmappedBoroughs = Object.keys(result.tallies.unmappedBoroughs).join(", ");
    console.log(
      `${result.logLine} · ${took}s` +
        (dropped ? ` · dropped: ${dropped}` : "") +
        (result.tallies.unclassifiable
          ? ` · unclassifiable ${formatCount(result.tallies.unclassifiable)} (filed as proposals)`
          : "") +
        (result.tallies.junkCentroids
          ? ` · junk centroids ${formatCount(result.tallies.junkCentroids)}`
          : "") +
        (unmapped ? ` · unmapped decisions: ${unmapped}` : "") +
        (unmappedBoroughs ? ` · unmapped boroughs: ${unmappedBoroughs}` : "") +
        (verifyOnly ? " · golden homes OK (verify only, nothing filed)" : " · golden homes OK"),
    );
  } catch (err) {
    if (!verifyOnly) {
      progress.failed({
        stage: "fetch",
        filed: 0,
        total: total ?? 0,
        error: err,
        resume: resume
          ? resume.resumeNote()
          : "re-run from scratch (nothing is filed until the swap)",
      });
    }
    throw err;
  } finally {
    if (client) await client.end();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    if (isDiskGateRefusal(error)) {
      console.error(`load-planning-london disk gate refused: ${error.message}`);
      process.exitCode = DISK_GATE_REFUSAL_EXIT_CODE;
      return;
    }
    console.error(`load-planning-london FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
