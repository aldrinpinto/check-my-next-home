// LSOA Census base totals loader — ONS via Nomis bulk
// downloads (plan step M5.16, gap G5; founder ruling Q5).
//
// Files the two LSOA-level Census 2021 totals the benefits
// report block (M8.1(c)) states and divides by — TS021's
// total (all usual residents) and TS054's total (all
// households) — into lsoa_bases (migration 0013). M5.8
// filed the Census at MSOA grain deliberately, so until
// this loader no filed fact sized an LSOA: the block's
// header ("the small area containing this home — [name],
// 625 households, 1,489 residents") and the
// households-on-UC share both read these two numbers.
//
// The source is the one the census loader already trusts:
// the same two keyless Nomis bulk zips, whose LSOA CSVs sit
// beside the MSOA ones load-census reads (Open Government
// Licence v3.0; no registration, no key). Only the Total
// column of each file files — the category detail lives at
// MSOA grain in census_stats and is not duplicated here.
//
// A ONE-OFF, static load like the census itself (the
// runner's static class): Census Day 2021-03-21 is every
// row's source_date. England and Wales only — the LSOA
// files hold exactly the 35,672 E&W LSOAs; Scotland and
// Northern Ireland have no LSOA codes and no rows, and
// serving prints their named not-covered state.
//
// All-or-nothing, like load-census: both files parse and
// validate (identical coverage, agreeing names, the golden
// totals exact) before anything files, and the swap is one
// transaction.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import yauzl from "yauzl";
import { createLoaderResume } from "./loader-resume.mjs";
import { checkDiskGate, DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import {
  createBatchWatch,
  createProgressLogger,
  formatCount,
  formatDuration,
} from "./progress.mjs";
import { isTransientFetchError, TRANSIENT_RETRY_BUDGET_MS } from "./flood-resume.mjs";

const { Pool } = pg;

export const SOURCE_NAME = "ONS Census 2021 via Nomis (bulk download)";
// Census Day — the reference date of every figure.
export const SOURCE_DATE = "2021-03-21";
export const BULK_BASE = "https://www.nomisweb.co.uk/output/census/2021";
export const USER_AGENT = "CheckMyNextHome/1.0 (+https://checkmynexthome.co.uk)";
export const LSOA_COUNT = 35672;

// The two datasets and the exact published header of each
// file's Total column — the header is the contract, as in
// load-census: a re-issue that renames the total fails the
// load loudly rather than filing a neighbouring column.
export const BASE_DATASETS = [
  { code: "ts021", totalHeader: "Ethnic group: Total: All usual residents", field: "residents" },
  { code: "ts054", totalHeader: "Tenure of household: Total: All households", field: "households" },
];

// The three universal golden homes' LSOAs — measured from
// the live bulk files at the build's first pull (13 Nov
// 2026), the same pull the fixture was cut from.
export const GOLDEN = {
  E01021395: { name: "Braintree 018C", residents: 1489, households: 625 },
  E01003511: { name: "Newham 036A", residents: 1923, households: 671 },
  E01030396: { name: "Epsom and Ewell 010D", residents: 2487, households: 852 },
};

// --- CSV parsing ----------------------------------------------
// (A local copy of load-census's quote-aware parser — each
// loader in this codebase is self-contained.)

export function parseCsvText(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\ufeff/, ""); // strips a BOM if the file carries one
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

// Parse one dataset's LSOA CSV into code → { name, total },
// asserting the header contract exactly.
export function parseLsoaCsv(text, dataset) {
  const rows = parseCsvText(text);
  if (rows.length < 2) throw new Error(`${dataset.code}: the LSOA CSV is empty`);
  const header = rows[0].map((h) => h.trim());
  const nameAt = header.indexOf("geography");
  const codeAt = header.indexOf("geography code");
  const totalAt = header.indexOf(dataset.totalHeader);
  if (nameAt === -1 || codeAt === -1)
    throw new Error(`${dataset.code}: the LSOA CSV has no geography / geography code columns`);
  if (totalAt === -1)
    throw new Error(
      `${dataset.code}: the LSOA CSV carries no "${dataset.totalHeader}" column — the shape changed (the header is the contract)`,
    );
  const areas = new Map();
  for (const row of rows.slice(1)) {
    const code = (row[codeAt] ?? "").trim();
    if (!/^[EW]01\d{6}$/.test(code))
      throw new Error(
        `${dataset.code}: a row's geography code is "${code}" — not a 2021 LSOA code`,
      );
    if (areas.has(code)) throw new Error(`${dataset.code}: ${code} appears twice`);
    const raw = (row[totalAt] ?? "").trim();
    if (!/^\d+$/.test(raw))
      throw new Error(
        `${dataset.code}: the total for ${code} is "${raw}" — not a published non-negative integer`,
      );
    areas.set(code, { name: (row[nameAt] ?? "").trim(), total: Number(raw) });
  }
  return areas;
}

// Merge the two parsed totals into filing rows. Both files
// must cover exactly the same LSOAs and agree on each
// area's published name — a partial base set never files.
export function buildRows(parsedByCode) {
  const [first, second] = BASE_DATASETS;
  const a = parsedByCode.get(first.code);
  const b = parsedByCode.get(second.code);
  if (!a || !b) throw new Error("both base datasets must be parsed before rows are built");
  if (a.size !== b.size)
    throw new Error(
      `the datasets disagree on coverage: ${first.code} holds ${a.size} areas, ${second.code} holds ${b.size} — a partial base set must never file`,
    );
  const rows = [];
  for (const [code, areaA] of a) {
    const areaB = b.get(code);
    if (!areaB)
      throw new Error(
        `the datasets disagree on coverage: ${code} is in ${first.code} but not in ${second.code}`,
      );
    if (areaA.name !== areaB.name)
      throw new Error(
        `${code}: the area name disagrees between datasets ("${areaA.name}" vs "${areaB.name}")`,
      );
    rows.push({
      lsoaCode: code,
      lsoaName: areaA.name,
      [first.field]: areaA.total,
      [second.field]: areaB.total,
    });
  }
  return rows.sort((x, y) => (x.lsoaCode < y.lsoaCode ? -1 : 1));
}

export function goldenChecks(rows, { full }) {
  const failures = [];
  const byCode = new Map(rows.map((r) => [r.lsoaCode, r]));
  for (const [code, golden] of Object.entries(GOLDEN)) {
    const row = byCode.get(code);
    if (!row) {
      failures.push(`${code} (${golden.name}) is missing from the load`);
      continue;
    }
    if (row.lsoaName !== golden.name)
      failures.push(`${code}: filed name "${row.lsoaName}", expected "${golden.name}"`);
    if (row.residents !== golden.residents)
      failures.push(`${golden.name}: residents is ${row.residents}, expected ${golden.residents}`);
    if (row.households !== golden.households)
      failures.push(
        `${golden.name}: households is ${row.households}, expected ${golden.households}`,
      );
  }
  if (full && rows.length !== LSOA_COUNT)
    failures.push(`the load holds ${rows.length} areas, expected exactly ${LSOA_COUNT} LSOAs`);
  return failures;
}

// --- filing -----------------------------------------------------
//
// Stage-table swap — the house pattern, one transaction
// (BEGIN before the ON COMMIT DROP stage create; the column
// names are migration 0013's own, pinned by the
// schema-contract tests).

/**
 * @param {any} pool
 * @param {any[]} rows
 * @param {string} retrievedAt
 * @param {{ progress?: import("./progress.mjs").ProgressLogger | null, resume?: { restart?: boolean } | null }} [options]
 */
export async function fileLsoaBases(
  pool,
  rows,
  retrievedAt,
  { progress = null, resume: resumeOpts = null } = {},
) {
  // BUG-265: the stage flushes are the run's long phase — a
  // line every twentieth of the flushes, a heartbeat, and a
  // warning for a flush over 3x the recent average.
  // BUG-368: with the resume option the stage is a PERSISTENT
  // table (migration 0048) and a loader_checkpoint row records
  // the last fully staged flush, so a killed run resumes
  // instead of restarting. Without it the filing is exactly
  // the one-shot transaction below (a TEMP stage inside one
  // BEGIN…COMMIT). The edition is Census Day itself — the
  // load is a static one-off, so the edition never changes
  // between runs of the same census.
  const totalFlushes = Math.ceil(rows.length / 500);
  const stageTally = progress?.tally({
    label: "stage",
    total: totalFlushes,
    every: Math.max(1, Math.ceil(totalFlushes / 20)),
    unit: "flushes",
  });
  const stageWatch = createBatchWatch();
  let flushCount = 0;
  let stagedRows = 0;
  progress?.stage(`filing ${formatCount(rows.length)} LSOA bases...`);
  const client = await pool.connect();
  let resume = null;
  try {
    if (resumeOpts) {
      await client.query(`CREATE TABLE IF NOT EXISTS lsoa_bases_stage (
        lsoa_code text, lsoa_name text, residents integer, households integer,
        source_name text, source_date date,
        seq bigint NOT NULL, UNIQUE (seq)
      ) TABLESPACE staging_space`);
      resume = createLoaderResume(client, {
        loader: "load-lsoa-bases",
        stageTable: "lsoa_bases_stage",
        progress,
        restart: resumeOpts.restart ?? false,
      });
      const prep = await resume.prepare({ edition: SOURCE_DATE, expected: rows.length });
      if (prep.resumed) {
        stagedRows = prep.checkpoint.filed_count;
        // The tally counts absolute flushes, so a resumed
        // run's first tick lands at its true position.
        // Ceil, not floor: the last flush may be partial, and a
        // fully staged resume must finish at total/total, not
        // one short (a kill during the swap resumes here).
        flushCount = Math.ceil(stagedRows / 500);
      }
    } else {
      await client.query("BEGIN");
      await client.query(`CREATE TEMP TABLE lsoa_bases_stage (
      lsoa_code text, lsoa_name text, residents integer, households integer,
      source_name text, source_date date
    ) ON COMMIT DROP`);
    }
    const values = [];
    const params = [];
    const flush = async () => {
      if (values.length === 0) return;
      const started = Date.now();
      const flushedRows = values.length;
      await client.query(
        resume
          ? `INSERT INTO lsoa_bases_stage (lsoa_code, lsoa_name, residents, households, source_name, source_date, seq) VALUES ${values.join(", ")}`
          : `INSERT INTO lsoa_bases_stage (lsoa_code, lsoa_name, residents, households, source_name, source_date) VALUES ${values.join(", ")}`,
        params,
      );
      values.length = 0;
      params.length = 0;
      stagedRows += flushedRows;
      flushCount += 1;
      const { tookMs, averageMs, slow } = stageWatch.observe(Date.now() - started);
      stageTally?.tick(flushCount);
      progress?.heartbeat({ stage: "stage", done: flushCount, total: totalFlushes });
      if (slow) {
        progress?.warning({
          what: "stage flush duration",
          value: `flush ${flushCount} took ${formatDuration(tookMs)}`,
          threshold: `3x recent average ${formatDuration(averageMs)}`,
        });
      }
      if (resume) {
        await resume.checkpoint({
          edition: SOURCE_DATE,
          expected: rows.length,
          nextStartIndex: stagedRows,
          read: stagedRows,
          filed: stagedRows,
          unit: "LSOAs",
        });
      }
    };
    for (let i = stagedRows; i < rows.length; i += 1) {
      const row = rows[i];
      const base = params.length;
      if (resume) {
        values.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`,
        );
        params.push(
          row.lsoaCode,
          row.lsoaName,
          row.residents,
          row.households,
          SOURCE_NAME,
          SOURCE_DATE,
          resume.takeSeq(1),
        );
      } else {
        values.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`,
        );
        params.push(
          row.lsoaCode,
          row.lsoaName,
          row.residents,
          row.households,
          SOURCE_NAME,
          SOURCE_DATE,
        );
      }
      if (values.length >= 500) await flush();
    }
    await flush();
    stageTally?.finish(flushCount);
    // BUG-412: the pre-filing disk gate — measure what
    // this filing will cost against the disk before the
    // swap starts. A refusal throws DiskGateRefusal and
    // leaves staging + checkpoint standing; nothing live
    // is touched.
    await checkDiskGate(client, {
      stageTable: "lsoa_bases_stage",
      progress,
      loaderName: "load-lsoa-bases",
    });
    if (resume) {
      const staged = await client.query("SELECT count(*)::int AS n FROM lsoa_bases_stage");
      if (staged.rows[0].n !== rows.length)
        throw new Error("the staged LSOA count does not match — rolling back");
      await client.query("BEGIN");
      try {
        await client.query("DELETE FROM lsoa_bases");
        await client.query(
          `INSERT INTO lsoa_bases (lsoa_code, lsoa_name, residents, households, source_name, source_date, loaded_at)
           SELECT lsoa_code, lsoa_name, residents, households, source_name, source_date, $1 FROM lsoa_bases_stage`,
          [retrievedAt],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
      // The run is complete: staging + checkpoint go together,
      // so nothing is left behind for the next census.
      await resume.clear();
    } else {
      await client.query("DELETE FROM lsoa_bases");
      await client.query(
        `INSERT INTO lsoa_bases (lsoa_code, lsoa_name, residents, households, source_name, source_date, loaded_at)
         SELECT lsoa_code, lsoa_name, residents, households, source_name, source_date, $1 FROM lsoa_bases_stage`,
        [retrievedAt],
      );
      await client.query("COMMIT");
    }
  } catch (err) {
    // BUG-412: a disk-gate refusal is not a filing failure —
    // nothing was filed and the staging + checkpoint stand
    // for the next run. Skip the failure line (and the
    // watch's auto-resume budget) but keep the cleanup.
    if (isDiskGateRefusal(err)) {
      if (!resumeOpts) await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
    progress?.failed({
      stage: "file",
      filed: stagedRows,
      total: rows.length,
      error: err,
      resume: resume
        ? resume.resumeNote()
        : "re-run from scratch (the swap is one transaction; nothing was filed)",
    });
    if (!resumeOpts) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// --- sources ----------------------------------------------------

export function zipUrl(code) {
  return `${BULK_BASE}/census2021-${code}.zip`;
}

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// BUG-385: a transient fetch failure is retried for up to 30
// minutes (TRANSIENT_RETRY_BUDGET_MS, founder-ordered 27 Nov
// 2026) — the same retry the flood loaders got in BUG-384.
// Past the budget the original error fails the run and it
// waits. The delay caps at the last schedule entry; a test
// may pass delaysMs: [] for instant retries. Non-transient
// failures throw at once (see isTransientFetchError).
/**
 * @param {string} url
 * @param {object} [opts]
 * @param {number[]} [opts.delaysMs]
 * @param {((error: any, attempt: number, delay: number, what: string) => void) | null} [opts.onRetry]
 * @param {number} [opts.retryBudgetMs]
 */
export async function fetchRetry(
  url,
  { delaysMs = RETRY_DELAYS_MS, onRetry = null, retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS } = {},
) {
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const response = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
      if (response.status >= 500 || response.status === 429) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for ${url}`);
        error.status = response.status;
        throw error;
      }
      return response;
    } catch (error) {
      if (!isTransientFetchError(error)) throw error;
      if (Date.now() - startedAt >= retryBudgetMs) throw error;
      const delay =
        delaysMs.length === 0 ? 0 : delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
      onRetry?.(error, attempt, delay, url);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// The LSOA CSV out of one bulk zip buffer.
export function readLsoaCsvFromZip(buffer, code) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      let settled = false;
      zip.readEntry();
      zip.on("entry", (entry) => {
        if (entry.fileName.split("/").pop()?.toLowerCase() !== `census2021-${code}-lsoa.csv`)
          return zip.readEntry();
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return reject(streamErr);
          const chunks = [];
          stream.on("data", (c) => chunks.push(c));
          stream.on("end", () => {
            settled = true;
            resolve(Buffer.concat(chunks).toString("utf8"));
          });
          stream.on("error", reject);
        });
      });
      zip.on("error", reject);
      zip.on("end", () => {
        if (!settled)
          reject(new Error(`the ${code} bulk zip holds no census2021-${code}-lsoa.csv entry`));
      });
    });
  });
}

async function downloadDatasetCsv(code, fetchOpts) {
  const response = await fetchRetry(zipUrl(code), fetchOpts);
  const buffer = Buffer.from(await response.arrayBuffer());
  return readLsoaCsvFromZip(buffer, code);
}

// One dataset from a local folder: the loose LSOA CSV (the
// fixture's layout), or the founder-downloaded bulk zip.
export function readDatasetFromDir(dir, code) {
  const csvPath = join(dir, `census2021-${code}-lsoa.csv`);
  if (existsSync(csvPath)) return Promise.resolve(readFileSync(csvPath, "utf8"));
  const zipPath = join(dir, `census2021-${code}.zip`);
  if (existsSync(zipPath)) return readLsoaCsvFromZip(readFileSync(zipPath), code);
  return Promise.reject(
    new Error(
      `${dir} holds neither census2021-${code}-lsoa.csv nor census2021-${code}.zip — both datasets must be present (the load is all-or-nothing)`,
    ),
  );
}

/**
 * @param {{ kind: string, dir?: string }} source
 * @param {{ progress?: import("./progress.mjs").ProgressLogger | null }} [options]
 */
export async function loadLsoaBaseRows(source, { progress = null, fetchOpts } = {}) {
  const parsedByCode = new Map();
  for (const dataset of BASE_DATASETS) {
    // BUG-265: one line per dataset as it is read and parsed;
    // the published total applies only to a live read — the
    // fixture holds three areas, not the national 35,672.
    progress?.stage(`reading the ${dataset.code} LSOA totals...`);
    const text =
      source.kind === "dir"
        ? await readDatasetFromDir(source.dir, dataset.code)
        : await downloadDatasetCsv(dataset.code, fetchOpts);
    const parsed = parseLsoaCsv(text, dataset);
    progress?.count({
      label: `parse ${dataset.code}`,
      done: parsed.size,
      total: source.kind === "dir" ? null : LSOA_COUNT,
      unit: "LSOAs",
    });
    parsedByCode.set(dataset.code, parsed);
  }
  return { rows: buildRows(parsedByCode) };
}

function summaryLine(rows, filed) {
  return (
    `load-lsoa-bases · 2 census totals (TS021 residents, TS054 households) · ${formatCount(rows.length)} areas ${filed ? "filed" : "would file"} ` +
    `(Census Day 21 March 2021)`
  );
}

const DEFAULT_FIXTURE_DIR = fileURLToPath(
  new URL("../../tests/fixtures/lsoa-bases/", import.meta.url),
);

async function main() {
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf("--file");
  const fileArg = fileIdx >= 0 ? args[fileIdx + 1] : null;
  const fixtureMode = fileArg !== null;
  const verifyOnly = args.includes("--verify-only");
  // BUG-368: resume from the last checkpointed flush instead of
  // restarting; with no checkpoint this is a fresh start.
  const restart = args.includes("--restart");
  const source = fixtureMode
    ? { kind: "dir", dir: fileArg ?? DEFAULT_FIXTURE_DIR }
    : { kind: "live" };
  // BUG-265: the read phase logs while it works; a read
  // failure names the read as the stage (filing failures
  // carry their own line from fileLsoaBases).
  const progress = createProgressLogger({ name: "load-lsoa-bases" });
  let rows;
  try {
    ({ rows } = await loadLsoaBaseRows(source, { progress }));
  } catch (err) {
    progress.failed({ stage: "read", filed: 0, error: err, resume: "re-run (nothing filed)" });
    throw err;
  }
  const golden = goldenChecks(rows, { full: !fixtureMode });
  if (golden.length > 0) throw new Error(`golden checks failed: ${golden.join("; ")}`);
  if (verifyOnly) {
    console.log(`${summaryLine(rows, false)} — golden areas OK (verify-only: nothing filed)`);
    return;
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    // BUG-368: stage resumably — a killed run's staging +
    // checkpoint survive, and the next run resumes from the
    // checkpoint instead of re-staging.
    await fileLsoaBases(pool, rows, new Date().toISOString(), { progress, resume: { restart } });
  } finally {
    await pool.end();
  }
  console.log(`${summaryLine(rows, true)} — golden areas OK`);
}

// Run only as a script (run-loaders / npm), never on import.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((err) => {
    // BUG-412: a gate refusal is not a failure — its own
    // line (no "FAILED") and its own exit code, so the
    // progress watch does not count it toward the resume
    // guard.
    if (isDiskGateRefusal(err)) {
      console.error(`load-lsoa-bases disk gate refused: ${err.message}`);
      process.exit(DISK_GATE_REFUSAL_EXIT_CODE);
    }
    console.error(`load-lsoa-bases FAILED: ${err.message}`);
    process.exit(1);
  });
}
