// Crime loader (plan step M4.3). Police.uk street-level crime counts,
// filed into each postcode's cached answers (postcode_cache.answers,
// key "crime") — counts only, never a score or a verdict.
//
//   npm run load:crime -- "CM3 2JT" "E16 1GN"
//   npm run load:crime -- --verify-only "CM3 2JT"
//   npm run load:crime -- --file tests/fixtures/police-uk "CM3 2JT" "E16 1GN"
//
// How it works:
//   1. Ask Police.uk which months exist and anchor everything to the
//      LATEST published month (the availability endpoint). Police.uk
//      publishes with a lag of about two months, so the freshness
//      guard fails the load — filing nothing — if the newest month
//      is more than three months behind today: stale data must be
//      an alerted failure, never a silent success (step M4.8 wires
//      the alert email; the old data keeps serving meanwhile).
//   2. For each postcode's directory point (from step M4.1), count
//      the street-level crimes within the API's 1-mile radius for
//      each of the 12 months ending at the latest month, and sum.
//   3. File the counts into the postcode's answers inside one
//      transaction, merging the "crime" key only — broadband and
//      EPC answers stored beside it are never touched — then read
//      the filed answer back and check the maths before commit.
//
// The plan's Check for M4.3: the 12-month window totals match the
// approved reports — 330 for CM3 2JT and 10,722 for E16 1GN over
// Oct 2025 – Sep 2026. The window rolls forward as new months
// publish, so the live proof checks the maths (filed total = the
// sum of the 12 monthly counts, window ending at the latest
// published month); the frozen approved totals are asserted in
// fixture mode, where the data is the captured window itself.
//
// M6.20 (decision D39) — the calibration populations file at
// the same moment, inside the same artefact, so numerator and
// denominator age together:
//   basisResidents — Basis B, the founder's ruling: the Census
//     2021 residents of the LSOAs containing the postcodes
//     within the same 1 mile of the postcode point, counted
//     whole. Live mode computes it from the filed directory +
//     lsoa_bases (computeBasisResidents below). FIXTURE MODE
//     NEVER COMPUTES IT: CI's lsoa_bases fixture holds only
//     the three golden LSOA rows, so a live computation there
//     would silently degrade to the rejected own-LSOA basis
//     while every count golden still passed — the fixture
//     pins the value per postcode (fixture.basisResidents,
//     the APPROVED_TOTALS precedent), and a postcode with no
//     pin files no basis.
//   national — the window's England figure { total,
//     residents }, read from crime_national_months (migration
//     0021, loader load-crime-national) when every month of
//     the window is filed there; null otherwise. The national
//     loader refreshes the embedding in already-filed
//     artefacts as later months land.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createLoaderResume } from "./loader-resume.mjs";
import { DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import { isTransientFetchError, TRANSIENT_RETRY_BUDGET_MS } from "./flood-resume.mjs";
import {
  createBatchWatch,
  createProgressLogger,
  formatCount,
  formatDuration,
} from "./progress.mjs";

const DATES_URL = "https://data.police.uk/api/crimes-street-dates";
const CRIMES_URL = "https://data.police.uk/api/crimes-street/all-crime";
const SOURCE_NAME = "Police.uk street-level crime";
const MAX_LAG_MONTHS = 3; // expected lag ~2 months, plus one of tolerance
const WINDOW_MONTHS = 12;

// BUG-441: how many monthly Police.uk reads run at once in
// countPostcodeAnswer. Four keeps the fetch polite — the old
// loop ran one at a time with a 250 ms pause — while landing
// the fetch phase inside the caller's 10 s wait
// (CRIME_LOAD_WAIT_MS): the sequential loop took ~13 s of
// fetch, longer than the bound, so a cold check always
// burned the full bound and served "still gathering".
export const CRIME_FETCH_CONCURRENCY = 4;

// The approved reports' totals for the Oct 2025 – Sep 2026 window,
// asserted in fixture mode only (the live window rolls forward).
const APPROVED_TOTALS = { "CM3 2JT": 330, "E16 1GN": 10722 };

export function monthIndex(yyyyMm) {
  const [y, m] = yyyyMm.split("-").map(Number);
  return y * 12 + (m - 1);
}
function monthName(index) {
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  return `${y}-${String(m).padStart(2, "0")}`;
}
export function windowMonths(latest) {
  const end = monthIndex(latest);
  return Array.from({ length: WINDOW_MONTHS }, (_, i) => monthName(end - (WINDOW_MONTHS - 1) + i));
}

// The loaders' haversine, verbatim in form (load-transport.mjs):
// earth radius 3,956 miles — the product's one distance basis.
export function haversineMiles(aLat, aLng, bLat, bLng) {
  const R = 3956;
  const r = Math.PI / 180;
  const h =
    Math.sin(((bLat - aLat) * r) / 2) ** 2 +
    Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(((bLng - aLng) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Basis B (M6.20, decision D39): the Census 2021 residents of
// the LSOAs containing the postcodes within 1 mile of the
// point, each LSOA counted whole. The candidate set is a
// generous degree box over the filed directory; the cut is
// the haversine itself, so the set is exactly the prep's
// measured set. Returns null — the named absence — when any
// LSOA in the set has no lsoa_bases row (a partial sum would
// be a wrong figure wearing a right one's clothes), or when
// the set is empty.
export async function computeBasisResidents(client, point) {
  const latDelta = 1.05 / 69.0;
  const lngDelta = 1.05 / (69.0 * Math.cos((point.lat * Math.PI) / 180));
  const { rows } = await client.query(
    `SELECT lsoa_code, latitude, longitude FROM postcode_cache
      WHERE lsoa_code IS NOT NULL
        AND latitude BETWEEN $1 AND $2
        AND longitude BETWEEN $3 AND $4`,
    [point.lat - latDelta, point.lat + latDelta, point.lng - lngDelta, point.lng + lngDelta],
  );
  const lsoas = new Set();
  for (const row of rows) {
    if (haversineMiles(point.lat, point.lng, row.latitude, row.longitude) <= 1) {
      lsoas.add(row.lsoa_code);
    }
  }
  if (lsoas.size === 0) return null;
  const { rows: bases } = await client.query(
    "SELECT lsoa_code, residents FROM lsoa_bases WHERE lsoa_code = ANY($1)",
    [[...lsoas]],
  );
  if (bases.length !== lsoas.size) return null;
  return bases.reduce((sum, row) => sum + row.residents, 0);
}

// The England denominator: England's Census 2021 residents
// from the same filed source as every circle's basis — the
// sum over lsoa_bases' E01 rows (56,490,108 on the full
// filing). Null while the bases are unfiled.
//
// Coverage guard (parity fix batch, 18 Nov 2026): the sum
// is England's ONLY when the bases are credibly the whole
// national filing — England has 33,755 LSOAs. A partial
// filing (the play server held 3 LSOAs / 5,899 residents)
// divided the national crime total by a village-sized base
// and served an England figure of 933,039 per 1,000. Below
// the floor the denominator does not exist: the figure is
// withheld, never approximated.
export const ENGLAND_BASE_MIN_AREAS = 30_000;
export async function englandResidents(client) {
  const { rows } = await client.query(
    "SELECT COALESCE(SUM(residents), 0)::int AS residents, COUNT(*)::int AS areas FROM lsoa_bases WHERE lsoa_code LIKE 'E01%'",
  );
  return rows[0].areas >= ENGLAND_BASE_MIN_AREAS ? rows[0].residents : null;
}

// The window's England figure for embedding, or null while
// any month of the window is uncounted in
// crime_national_months (migration 0021) or the denominator
// is unfiled. Shared with load-crime-national, which embeds
// the same figure into already-filed artefacts.
export async function nationalForWindow(client, months) {
  const { rows } = await client.query(
    "SELECT month, england_total FROM crime_national_months WHERE month = ANY($1)",
    [months],
  );
  if (rows.length !== months.length) return null;
  const residents = await englandResidents(client);
  if (residents === null) return null;
  return { total: rows.reduce((sum, row) => sum + row.england_total, 0), residents };
}

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// BUG-385: a transient fetch failure is retried for up to 30
// minutes (TRANSIENT_RETRY_BUDGET_MS, founder-ordered 27 Nov
// 2026) — the same retry the flood loaders got in BUG-384.
// Past the budget the original error fails the run and it
// waits. The delay caps at the last schedule entry; a test
// may pass delaysMs: [] for instant retries. Non-transient
// failures throw at once (see isTransientFetchError).
export async function fetchResponse(
  url,
  what,
  { delaysMs = RETRY_DELAYS_MS, onRetry = null, retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS } = {},
) {
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const response = await fetch(url);
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for ${what}`);
        error.status = response.status;
        throw error;
      }
      return response;
    } catch (error) {
      if (!isTransientFetchError(error)) throw error;
      if (Date.now() - startedAt >= retryBudgetMs) throw error;
      const delay =
        delaysMs.length === 0 ? 0 : delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
      onRetry?.(error, attempt, delay, what);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// BUG-385: the retry lives in fetchResponse now — this helper
// keeps its old shape and its old error message. The body
// read sits outside fetchResponse's try, so a malformed body
// fails fast instead of retrying. Note the behaviour change
// the retry brings: the old 2-attempt loop retried every
// HTTP failure once, including a 404; a non-transient
// failure now throws at once, with a single attempt.
export async function fetchJson(
  url,
  { delaysMs = RETRY_DELAYS_MS, onRetry = null, retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS } = {},
) {
  let response;
  try {
    response = await fetchResponse(url, "Police.uk", { delaysMs, onRetry, retryBudgetMs });
  } catch (err) {
    if (typeof err.status === "number")
      throw new Error(`Police.uk request failed: HTTP ${err.status} (${url})`);
    throw err;
  }
  return response.json();
}

// One postcode's count over the window — the per-postcode
// unit the resume stages (see beginFiling): the fetch is the
// run's long phase (12 monthly API reads per postcode), and
// the staged answer is what a resumed run reuses instead of
// counting again. onMonth fires after each month is counted
// with its record count and fetch duration, so the caller
// owns the tally, heartbeat and slow-fetch warning. BUG-441:
// the reads run through a small bounded pool (see
// CRIME_FETCH_CONCURRENCY) — the months are independent, so
// the pool lands the fetch phase inside the caller's 10 s
// wait, and the filed answer's month order stays the window
// order.
/**
 * @param {{ client?: any, fixture?: any, fileDir?: string | null, pc: string, months: string[], latest: string, onMonth?: ((args: { pc: string, month: string, count: number, tookMs: number }) => void) | null, delaysMs?: number[], onRetry?: ((error: any, attempt: number, delayMs: number, what: string) => void) | null, retryBudgetMs?: number, fetchConcurrency?: number }} options
 */
export async function countPostcodeAnswer({
  client = null,
  fixture = null,
  fileDir = null,
  pc,
  months,
  latest,
  onMonth = null,
  delaysMs = RETRY_DELAYS_MS,
  onRetry = null,
  retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
  fetchConcurrency = CRIME_FETCH_CONCURRENCY,
}) {
  let point;
  if (fixture) {
    point = fixture.points[pc];
    if (!point)
      throw new Error(
        `${pc}: no point in the fixture (fixture covers ${Object.keys(fixture.points).join(", ")})`,
      );
  } else {
    const res = await client.query(
      "SELECT latitude, longitude FROM postcode_cache WHERE postcode = $1",
      [pc],
    );
    if (res.rows.length === 0)
      throw new Error(
        `${pc}: not in the postcode directory — run the postcode loader (step M4.1) first`,
      );
    point = { lat: res.rows[0].latitude, lng: res.rows[0].longitude };
  }
  if (!point) throw new Error(`${pc}: no point available`);
  // BUG-441: the months are independent reads, so a small
  // bounded pool fetches them instead of one at a time — the
  // old sequential loop took ~13 s of fetch, longer than the
  // caller's 10 s wait. Each worker still pauses 250 ms
  // after a fetch (the old politeness pause, per fetch
  // rather than per month). Results land by month index, so
  // the filed answer's month order is the window order,
  // exactly as the sequential loop produced it, and the
  // categories sum the same way. BUG-445: onMonth fires once
  // per counted month, in window order — the fetch tally's
  // closing line carries the most recent tick's label, so
  // completion-order ticks made it name whichever month
  // finished last (CI run #444: 2026-07, not 2026-09).
  const perMonth = new Array(months.length);
  const categories = {};
  let nextMonth = 0;
  // BUG-445: the fetches stay parallel, but onMonth must fire
  // in window order (see the comment above). Each landing
  // records its callback args by month index; a single
  // promise chain serialises the callbacks and fires the
  // next expected month plus any consecutive months that
  // already landed, awaiting each callback before the next
  // fires. The chain is the only writer of nextToReport, so
  // two workers landing at once cannot interleave callbacks,
  // and each worker awaits the chain before fetching its
  // next month, so every callback has fired by the time the
  // pool drains.
  const landed = new Array(months.length);
  let nextToReport = 0;
  let reportChain = Promise.resolve();
  const reportDue = () => {
    reportChain = reportChain.then(async () => {
      while (nextToReport < months.length && landed[nextToReport]) {
        const args = landed[nextToReport];
        nextToReport += 1;
        await onMonth?.(args);
      }
    });
    return reportChain;
  };
  const fetchOneMonth = async () => {
    for (;;) {
      const index = nextMonth;
      nextMonth += 1;
      if (index >= months.length) return;
      const month = months[index];
      const fetchStarted = Date.now();
      const records = fixture
        ? JSON.parse(await readFile(join(fileDir, `${point.prefix}-${month}.json`), "utf8"))
        : await fetchJson(`${CRIMES_URL}?lat=${point.lat}&lng=${point.lng}&date=${month}`, {
            delaysMs,
            onRetry,
            retryBudgetMs,
          });
      const tookMs = Date.now() - fetchStarted;
      if (!Array.isArray(records))
        throw new Error(`${pc} ${month}: Police.uk response is not a list`);
      perMonth[index] = { month, count: records.length };
      for (const record of records) {
        const category = record.category ?? "unknown";
        categories[category] = (categories[category] ?? 0) + 1;
      }
      landed[index] = { pc, month, count: records.length, tookMs };
      await reportDue();
      if (!fixture) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(fetchConcurrency, months.length) }, () => fetchOneMonth()),
  );
  const total = perMonth.reduce((sum, m) => sum + m.count, 0);
  if (fixture && APPROVED_TOTALS[pc] !== undefined && total !== APPROVED_TOTALS[pc])
    throw new Error(
      `${pc}: fixture total is ${total}, but the approved report says ${APPROVED_TOTALS[pc]} — the counting basis has changed`,
    );
  const answer = {
    total,
    windowFrom: months[0],
    windowTo: latest,
    months: perMonth,
    categories,
    basis: "Street-level crimes recorded within 1 mile of the postcode point (Police.uk API)",
    sourceName: SOURCE_NAME,
    sourceDate: latest,
    loadedAt: new Date().toISOString(),
  };
  // M6.20 (D39): the calibration populations file with
  // the counts, in the same artefact. Fixture mode takes
  // the pinned basis from the fixture and NEVER computes
  // one (CI's lsoa_bases fixture holds only the three
  // golden rows — a computation there silently degrades
  // to the rejected own-LSOA basis); a postcode with no
  // pin files no basis. Live mode computes Basis B from
  // the filed directory + lsoa_bases.
  if (fixture) {
    const pinned = fixture.basisResidents?.[pc];
    if (typeof pinned === "number") answer.basisResidents = pinned;
  } else {
    const basisResidents = await computeBasisResidents(client, point);
    if (basisResidents !== null) answer.basisResidents = basisResidents;
  }
  // The England embedding: the window's filed national
  // figure, or null while any month is uncounted (the
  // national loader refreshes it later as months land).
  if (client) answer.national = await nationalForWindow(client, months);
  return answer;
}

// --- filing ------------------------------------------------------------

// Stage, merge — with resume support (BUG-368): each
// postcode's counted answer is staged into the PERSISTENT
// crime_stage table as it lands (migration 0048 — the parent
// adds the table at merge time; beginFiling still creates it,
// so the loader works on a database the migration has not
// yet reached), and a loader_checkpoint row records the last
// fully staged postcode, so a killed run resumes from the
// next unstaged postcode instead of re-counting the API.
//
// THE RESUME UNITS. The edition is the window's latest month:
// the window rolls forward only when Police.uk publishes, so
// a resumed run inside the same window reuses its staged
// answers, and a run after a new month publishes discards
// them and counts the new window. The expected count is the
// run's postcode list, known up front. The staging is per
// postcode (one row, seq = the postcode's ordinal in the
// staged set), so a run with the same length but a different
// postcode set still reuses exactly the staged postcodes it
// shares with the earlier run and counts the rest. The filing
// merge itself is unchanged: one transaction merging the
// crime key into each postcode's answers, read back and
// checked before commit, and a successful merge clears
// staging + checkpoint together (BUG-248 atomicity unchanged:
// the live answers change only on that complete, verified
// merge).
/**
 * Open the filing run's database client and resume handle
 * (BUG-368). The client is injectable so the resume tests
 * can file against a fake database; production passes none
 * and a real client is opened as before. The caller owns the
 * client when one is injected — only an owned client is
 * closed here.
 *
 * @param {import("./progress.mjs").ProgressLogger | null} [progress]
 * @param {{ restart?: boolean, client?: any }} [options]
 */
export async function beginFiling(
  progress = null,
  { restart = false, client: injectedClient = null } = {},
) {
  const client = injectedClient ?? new pg.Client({ connectionString: process.env.DATABASE_URL });
  const ownsClient = !injectedClient;
  if (ownsClient) await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS crime_stage (
         postcode text, answer jsonb NOT NULL,
         seq bigint NOT NULL, UNIQUE (seq)
       ) TABLESPACE staging_space`,
    );
  } catch (error) {
    if (ownsClient) await client.end().catch(() => {});
    throw error;
  }
  const resume = createLoaderResume(client, {
    loader: "load-crime",
    stageTable: "crime_stage",
    progress,
    restart,
  });
  let staged = 0;
  let seqNext = 0;
  let edition = null;
  let expected = null;
  /** @type {{ resumed: boolean, reason?: string, checkpoint?: any, prefix?: boolean }} */
  let resumePrep = { resumed: false };
  let stagedRows = [];
  return {
    resumePrep: () => resumePrep,
    resumeNote: () => resume.resumeNote(),
    // The staged answers the resumed run reuses — loaded by
    // prepareResume. The caller validates them against its
    // own context (the fixture totals, where they apply).
    stagedAnswers: () => stagedRows,
    // Decide, from the window's latest month and the staged
    // rows, whether this run resumes or starts from zero.
    // Called once, before the first postcode is counted.
    async prepareResume(ed, expectedCount) {
      edition = ed;
      expected = expectedCount;
      resumePrep = await resume.prepare({ edition, expected });
      stagedRows = [];
      if (resumePrep.resumed) {
        const cp = resumePrep.checkpoint;
        staged = cp.filed_count;
        seqNext = cp.filed_count;
        const { rows } = await client.query(
          "SELECT postcode, answer FROM crime_stage ORDER BY seq",
        );
        for (const row of rows) {
          const answer = typeof row.answer === "string" ? JSON.parse(row.answer) : row.answer;
          stagedRows.push({ postcode: row.postcode, answer });
        }
      }
      return resumePrep;
    },
    // Stage one postcode's counted answer and checkpoint it —
    // one progress line per committed postcode, never per
    // month. The insert and the checkpoint are separate
    // statements (the AQMA shape): a kill between them leaves
    // a staged row past the checkpoint, which prepare() trims,
    // so the resumed run re-counts exactly that postcode.
    async stageAnswer(pc, answer) {
      const seq = seqNext;
      seqNext += 1;
      await client.query(
        "INSERT INTO crime_stage (postcode, answer, seq) VALUES ($1, $2::jsonb, $3)",
        [pc, JSON.stringify(answer), seq],
      );
      staged += 1;
      if (edition) {
        await resume.checkpoint({
          edition,
          expected,
          nextStartIndex: staged,
          read: staged,
          filed: staged,
          state: {},
          unit: "postcodes",
        });
      }
    },
    // File every answer in the map — the merge the loader
    // always ran, unchanged except that it now clears the
    // staging + checkpoint on success, and its failure line
    // carries the resume note.
    async finishFiling(postcodes, answers, latest) {
      progress?.stage(`filing ${formatCount(postcodes.length)} crime answers`);
      // BUG-412: the pre-filing disk gate — measure what
      // this filing will cost against the disk before the
      // swap starts. A refusal throws DiskGateRefusal and
      // leaves staging + checkpoint standing; nothing live
      // is touched.
      await resume.checkDiskGate();
      await client.query("BEGIN");
      try {
        // BUG-390: the update loop previously ran silent —
        // a tally over it, plus a line per sub-step, so a
        // long filing shows its progress.
        const filingTally = progress?.tally({
          label: "filing",
          total: postcodes.length,
          every: Math.max(1, Math.ceil(postcodes.length / 10)),
          unit: "answers",
        });
        let filedCount = 0;
        for (const pc of postcodes) {
          const res = await client.query(
            "UPDATE postcode_cache SET answers = answers || $1::jsonb WHERE postcode = $2",
            [JSON.stringify({ crime: answers.get(pc) }), pc],
          );
          if (res.rowCount === 0)
            throw new Error(
              `${pc}: not in the postcode directory — run the postcode loader (step M4.1) first`,
            );
          filedCount += 1;
          filingTally?.tick(filedCount);
        }
        filingTally?.finish(filedCount);
        progress?.stage("filing · verifying filed answers");
        for (const pc of postcodes) {
          const res = await client.query(
            "SELECT answers->'crime' AS crime FROM postcode_cache WHERE postcode = $1",
            [pc],
          );
          const filed = res.rows[0]?.crime;
          const expectedAnswer = answers.get(pc);
          if (
            !filed ||
            filed.total !== expectedAnswer.total ||
            filed.windowTo !== latest ||
            filed.months?.length !== WINDOW_MONTHS ||
            filed.basisResidents !== expectedAnswer.basisResidents
          )
            throw new Error(
              `${pc}: the filed crime answer does not match the counted figures — rolling back`,
            );
        }
        progress?.stage("filing · filed answers verified");
        await client.query("COMMIT");
        progress?.stage(
          `filing · swap committed · ${formatCount(postcodes.length)} crime answers live`,
        );
      } catch (error) {
        // BUG-265: the filing transaction rolls back, so
        // nothing is filed on failure.
        progress?.failed({
          stage: "file",
          filed: 0,
          total: postcodes.length,
          error,
          resume: resume.resumeNote(),
        });
        await client.query("ROLLBACK");
        throw error;
      }
      // The run is complete: staging + checkpoint go together,
      // so nothing is left behind for the next window.
      await resume.clear();
      if (ownsClient) await client.end().catch(() => {});
    },
    async abortFiling() {
      // The staging + checkpoint STAY: they are the next run's
      // resume point. A run that never prepared leaves whatever
      // a previous run left, and the next run's prepare()
      // validates or discards it.
      if (ownsClient) await client.end().catch(() => {});
    },
  };
}

async function main() {
  const startedAt = Date.now();
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  const fileIdx = args.indexOf("--file");
  const fileDir = fileIdx >= 0 ? args[fileIdx + 1] : null;
  const postcodes = args
    .filter((a, i) => !a.startsWith("--") && i !== fileIdx + 1)
    .map((pc) => pc.trim().toUpperCase());
  if (postcodes.length === 0)
    throw new Error('name at least one postcode, e.g. load-crime -- "CM3 2JT"');

  const fixture = fileDir
    ? JSON.parse(await readFile(join(fileDir, "fixture.json"), "utf8"))
    : null;

  // 1 — the latest published month, and the freshness guard.
  const dates = fixture
    ? JSON.parse(await readFile(join(fileDir, fixture.datesFile), "utf8"))
    : await fetchJson(DATES_URL);
  const latest = dates
    .map((d) => d.date)
    .sort()
    .at(-1);
  if (!latest) throw new Error("Police.uk availability list is empty");
  const today = fixture ? fixture.today : new Date().toISOString().slice(0, 10);
  const lag = monthIndex(today.slice(0, 7)) - monthIndex(latest);
  if (lag > MAX_LAG_MONTHS)
    throw new Error(
      `freshness guard: the newest Police.uk month is ${latest}, ${lag} months behind ${today.slice(0, 7)} (expected lag ~2, tolerance ${MAX_LAG_MONTHS}) — treating this as a failed load; the previous data keeps serving`,
    );
  const months = windowMonths(latest);

  const connectionString = process.env.DATABASE_URL;
  // BUG-368: resume from the last staged postcode instead of
  // re-counting the API; with no checkpoint this is a fresh
  // start. Verify-only never stages (as before — it files
  // nothing).
  const restart = args.includes("--restart");
  let client = null;
  if (!fixture || !verifyOnly) {
    if (!connectionString) throw new Error("DATABASE_URL is not set (see .env.example, Key K6)");
    client = new pg.Client({ connectionString });
    await client.connect();
  }
  // BUG-265: one logger for the run — a stage marker per
  // postcode, a tally over the postcode-month fetches, and
  // the filing stage below.
  const progress = createProgressLogger({ name: "load-crime" });
  const fetchTally = progress.tally({
    label: "fetch",
    total: postcodes.length * months.length,
    every: months.length,
    unit: "months",
  });
  const fetchWatch = createBatchWatch();
  let fetchedMonths = 0;
  // BUG-265: the filing catch below reports its own
  // stage — this flag keeps the outer catch from
  // mislabelling a filing failure as a fetch failure.
  let fileFailed = false;
  let countedPostcodes = 0;
  // The filer shares the run's client (it closes only a
  // client it opened itself): the count loop needs the same
  // client for directory points and the national embedding.
  let filer = null;
  if (!verifyOnly && client) filer = await beginFiling(progress, { restart, client });

  // One month's tally tick, heartbeat and slow-fetch warning
  // — the count loop's per-month bookkeeping, owned here so
  // the extracted counter stays a pure count.
  const onMonth = async ({ pc, month, count, tookMs }) => {
    const { averageMs, slow } = fetchWatch.observe(tookMs);
    fetchedMonths += 1;
    fetchTally.tick(fetchedMonths, `${pc} ${formatCount(count)} crimes in ${month}`);
    progress.heartbeat({
      stage: "fetch",
      done: fetchedMonths,
      total: postcodes.length * months.length,
      every: months.length,
    });
    if (slow && tookMs >= 1000) {
      progress.warning({
        what: "month fetch duration",
        value: `${pc} ${month} took ${formatDuration(tookMs)}`,
        threshold: `3x recent average ${formatDuration(averageMs)}`,
      });
    }
  };

  try {
    // 2 — count, per postcode.
    const answers = new Map();
    if (filer) {
      const prep = await filer.prepareResume(latest, postcodes.length);
      if (prep.resumed) {
        for (const staged of filer.stagedAnswers()) {
          if (!postcodes.includes(staged.postcode)) continue;
          // The staged answer stands — but a fixture run
          // still proves it against the approved totals.
          if (
            fixture &&
            APPROVED_TOTALS[staged.postcode] !== undefined &&
            staged.answer.total !== APPROVED_TOTALS[staged.postcode]
          )
            throw new Error(
              `${staged.postcode}: staged total is ${staged.answer.total}, but the approved report says ${APPROVED_TOTALS[staged.postcode]} — the counting basis has changed`,
            );
          answers.set(staged.postcode, staged.answer);
        }
      }
    }
    for (const pc of postcodes) {
      if (answers.has(pc)) {
        // Resumed: the staged answer stands, so its 12
        // months count toward the fetch tally without a
        // re-read.
        progress.stage(`counting ${pc} — resumed from staging`);
        fetchedMonths += months.length;
        fetchTally.tick(
          fetchedMonths,
          `${pc} ${formatCount(answers.get(pc).total)} crimes (resumed)`,
        );
        countedPostcodes += 1;
        continue;
      }
      progress.stage(`counting ${pc} — ${months.length} months within 1 mile`);
      const answer = await countPostcodeAnswer({
        client,
        fixture,
        fileDir,
        pc,
        months,
        latest,
        onMonth,
      });
      answers.set(pc, answer);
      countedPostcodes += 1;
      if (filer) await filer.stageAnswer(pc, answer);
    }
    fetchTally.finish(fetchedMonths);

    const summary = () =>
      `load-crime · latest month ${latest} · window ${months[0]}..${latest} · ${postcodes
        .map((pc) => `${pc} ${formatCount(answers.get(pc).total)} crimes`)
        .join(" · ")}`;

    if (verifyOnly) {
      console.log(
        `${summary()} · golden homes OK (verify only, nothing filed) · ${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
      return;
    }

    // 3 — file it: merge the crime key into each postcode's answers,
    // in one transaction, and read back before commit.
    try {
      await filer.finishFiling(postcodes, answers, latest);
    } catch (error) {
      // BUG-265: the filing failure is reported by
      // finishFiling itself.
      fileFailed = true;
      throw error;
    }
    console.log(`${summary()} · golden homes OK · ${Math.round((Date.now() - startedAt) / 1000)}s`);
  } catch (err) {
    // BUG-265: a fetch/count failure files nothing. (A filing
    // failure is reported by the inner catch above.)
    if (!fileFailed) {
      progress.failed({
        stage: "fetch",
        filed: countedPostcodes,
        total: postcodes.length,
        error: err,
        resume: filer
          ? filer.resumeNote()
          : "re-run from scratch (nothing is filed until the filing step)",
      });
      if (filer) await filer.abortFiling();
    }
    throw err;
  } finally {
    if (client) await client.end();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    // BUG-412: a gate refusal is not a failure — its own
    // line (no "FAILED") and its own exit code, so the
    // progress watch does not count it toward the resume
    // guard.
    if (isDiskGateRefusal(error)) {
      console.error(`load-crime disk gate refused: ${error.message}`);
      process.exitCode = DISK_GATE_REFUSAL_EXIT_CODE;
      return;
    }
    console.error(`load-crime FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
