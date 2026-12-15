// Organisation-bridge loader (plan step M12.10(b), BUG-506).
// Files the bridge between the directory's council NAME and the
// platform's organisation entity, so the brownfield and
// Article 4 supplier gates can answer from filed data instead
// of their hardcoded fail-safe false.
//
//   npm run load:organisation-bridge
//   npm run load:organisation-bridge -- --verify-only
//   npm run load:organisation-bridge -- --file tests/fixtures/organisation-bridge
//
// The join is on the ONS local-authority district code, never
// on the platform's own name: the platform calls entity 163
// "London Borough of Hackney" while the directory (and the
// council-tax join) calls it "Hackney". Two sources meet on
// the code:
//
//   - the platform's local-authority bulk file (the
//     organisation register), which carries the district code
//     and the entity per authority;
//   - the ONSPD local-authority-district names lookup, the
//     same lookup the postcodes loader files the directory
//     council name from — so the bridge's names are
//     byte-identical to postcode_cache's.
//
// Ended authorities are excluded and counted. So are
// authorities that are not districts at all — the county
// councils, the combined authorities and the Greater London
// Authority carry a code that is not a local-authority
// district code, and no postcode's directory council is one
// of them (a postcode in Essex has the directory council
// "Braintree", never "Essex County Council"). A current
// authority of district type (NMD, UA, MD, LBO) with no
// district code, no LAD name, a duplicate district code or
// a duplicate council name is a contract failure — never a
// silently missing bridge row, because a missing row would
// serve "not published" to a council that does publish.
//
// The district codes disagree between the two sources for
// two metropolitan districts: the ONS reissued Barnsley and
// Sheffield's codes in the April 2025 LAD release
// (E08000016 -> E08000038, E08000019 -> E08000039), and the
// platform's register (February 2025) still carries the old
// codes. DISTRICT_REISSUES maps the old code to the new one
// so the join lands; an entry is removed as the platform's
// register updates, the house correction-map pattern
// (BUG-344(b)).
//
// Source: planning.data.gov.uk bulk CSV (local-authority
// dataset), built from the platform's organisation register,
// Open Government Licence v3.0. The file carries no edition
// date, so the source date is the platform retrieval date.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createLoaderResume } from "./loader-resume.mjs";
import { DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import { fetchText } from "./load-brownfield.mjs";
import { downloadEdition, loadLookups, resolveLatestEdition } from "./load-postcodes.mjs";
import {
  createBatchWatch,
  createProgressLogger,
  formatCount,
  formatDuration,
  withFilingPulse,
} from "./progress.mjs";

const FILE_URL = "https://files.planning.data.gov.uk/dataset/local-authority.csv";
const SOURCE_ORGANISATION_BRIDGE =
  "planning.data.gov.uk — local-authority register (Open Government Licence v3.0)";

// The golden councils, by directory name to platform entity:
// Braintree, Newham, Epsom and Ewell (the brownfield goldens)
// plus Hackney (entity 163, the BUG-506 proof council) plus
// Barnsley and Sheffield, which pin the April 2025 code
// reissue (their platform rows carry the old codes).
const GOLDEN = new Map([
  ["Braintree", "56"],
  ["Newham", "246"],
  ["Epsom and Ewell", "129"],
  ["Hackney", "163"],
  ["Barnsley", "50"],
  ["Sheffield", "294"],
]);

// District codes the ONS reissued in the April 2025 LAD
// release, mapped from the code the platform's register
// still carries to the code the ONSPD lookup carries.
// Remove an entry when the platform's register updates.
const DISTRICT_REISSUES = new Map([
  ["E08000016", "E08000038"], // Barnsley
  ["E08000019", "E08000039"], // Sheffield
]);

// The platform's district types: non-metropolitan district,
// unitary, metropolitan district, London borough. A current
// row of any other type is not a district and is excluded,
// never a contract failure.
const LAD_TYPES = new Set(["NMD", "UA", "MD", "LBO"]);

// One CSV parser, quote-aware and header-keyed (the house copy).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const push = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    push();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") push();
    else if (ch === "\n") endRow();
    else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length > 0) endRow();
  const header = rows[0].map((h) => h.replace(/^﻿/, "").trim());
  return rows
    .slice(1)
    .filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""))
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

// Current district authorities only: ended excluded and
// counted, non-district authorities (county councils,
// combined authorities, the Greater London Authority)
// excluded and counted; every current district must join —
// a missing district code, a missing LAD name for a district
// type, a duplicate district or a duplicate council name is
// a contract failure, never a skipped row.
/**
 * @param {any[]} rows
 * @param {Map<string, string>} ladNameByCode
 * @param {{ progress?: import("./progress.mjs").ProgressLogger | null }} [options]
 */
export function processBridge(rows, ladNameByCode, { progress = null } = {}) {
  const processTally = progress?.tally({
    label: "process",
    total: rows.length,
    every: 5000,
    unit: "rows",
  });
  let ended = 0;
  let notDistrict = 0;
  const filed = [];
  const seenDistricts = new Set();
  const seenNames = new Set();
  let rowsSeen = 0;
  for (const row of rows) {
    rowsSeen += 1;
    processTally?.tick(rowsSeen);
    if ((row["end-date"] ?? "") !== "") {
      ended += 1;
      continue;
    }
    const district = (row["local-authority-district"] ?? "").trim();
    if (district === "")
      throw new Error(
        `contract failure: authority entity ${row.entity ?? "?"} has no local-authority-district`,
      );
    // The ONS reissued this district's code in April 2025;
    // the platform's register still carries the old one.
    const currentDistrict = DISTRICT_REISSUES.get(district) ?? district;
    const councilName = ladNameByCode.get(currentDistrict);
    if (!councilName) {
      if (LAD_TYPES.has((row["local-authority-type"] ?? "").trim()))
        throw new Error(
          `contract failure: no LAD name for district ${district} — the bridge is incomplete`,
        );
      // Not a district (county council, combined authority,
      // the Greater London Authority): no postcode's
      // directory council is one of these.
      notDistrict += 1;
      continue;
    }
    if (seenDistricts.has(currentDistrict))
      throw new Error(
        `contract failure: duplicate district ${currentDistrict} in the local-authority file`,
      );
    seenDistricts.add(currentDistrict);
    if (seenNames.has(councilName))
      throw new Error(`contract failure: duplicate council name ${councilName} in the bridge`);
    seenNames.add(councilName);
    const entity = (row["organisation-entity"] ?? row.entity ?? "").trim();
    if (entity === "")
      throw new Error(
        `contract failure: authority for district ${district} has no organisation entity`,
      );
    filed.push({
      councilName,
      organisationEntity: entity,
      localAuthorityDistrict: currentDistrict,
      organisationName: (row.name ?? "").trim(),
    });
  }
  processTally?.finish(rows.length);
  return { total: rows.length, ended, notDistrict, filed };
}

function checkGolden(processed, fixtureMode) {
  const fails = [];
  const expect = (condition, message) => {
    if (!condition) fails.push(message);
  };
  const byName = new Map(processed.filed.map((r) => [r.councilName, r.organisationEntity]));
  for (const [name, entity] of GOLDEN)
    expect(
      byName.get(name) === entity,
      `the bridge must resolve ${name} to entity ${entity}, got ${byName.get(name) ?? "nothing"}`,
    );
  if (!fixtureMode) {
    // Live: 296 English districts file (329 current
    // authorities less 33 that are not districts). A count
    // far off means the register or the LAD lookup moved.
    if (processed.filed.length < 280 || processed.filed.length > 310)
      throw new Error(
        `sanity failure: ${processed.filed.length} bridge rows is outside the expected band`,
      );
  }
  if (fails.length > 0) throw new Error(`golden checks failed:\n - ${fails.join("\n - ")}`);
}

// --- filing ------------------------------------------------------------

// Stage, count, swap — with resume support (BUG-368): the
// bridge staging is a PERSISTENT table now (migration 0048)
// and one loader_checkpoint row records the last fully
// staged 500-row chunk, so a killed run re-reads and
// re-processes the whole file (fast and deterministic) and
// stages only the rows past the checkpoint.
// BUG-248 atomicity is unchanged: live tables change ONLY
// on a complete, verified swap, in its own transaction;
// staging + checkpoint are dropped (clear()) after a
// successful swap, and stay on any failure.
/**
 * @param {import("./progress.mjs").ProgressLogger | null} [progress]
 * @param {{ restart?: boolean, client?: any }} [options]
 */
export async function beginFiling(
  progress = null,
  { restart = false, client: injectedClient = null } = {},
) {
  // The client is injectable so the resume tests can file
  // against a fake database; production passes none and a
  // real client is opened as before.
  const client = injectedClient ?? new pg.Client({ connectionString: process.env.DATABASE_URL });
  const ownsClient = !injectedClient;
  if (ownsClient) await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS organisation_bridge_stage (
         council_name text, organisation_entity text,
         local_authority_district text, organisation_name text,
         source_name text, source_date date,
         loaded_at timestamptz NOT NULL DEFAULT now(),
         seq bigint NOT NULL, UNIQUE (seq)
       ) TABLESPACE staging_space`,
    );
  } catch (error) {
    if (ownsClient) await client.end().catch(() => {});
    throw error;
  }
  const resume = createLoaderResume(client, {
    loader: "load-organisation-bridge",
    stageTable: "organisation_bridge_stage",
    progress,
    restart,
  });
  let edition = null;
  let expected = null;
  let staged = 0;
  // The failure line's resume note: the last checkpoint
  // written (prepare seeds it with the resumed checkpoint,
  // the staging loop advances it).
  let lastNote = "the start (nothing staged yet)";
  return {
    resumeNote: () => lastNote,
    filedSoFar: () => staged,
    // Decide, from the edition and the staged rows, whether
    // the run resumes or starts from zero. Returns the
    // prepare result; the caller slices the filed array
    // from its checkpoint's next_start_index.
    async prepareResume(ed, exp) {
      edition = ed;
      expected = exp;
      const prep = await resume.prepare({ edition: ed, expected: exp });
      if (prep.resumed) {
        staged = prep.checkpoint.filed_count;
        lastNote = resume.resumeNote();
      }
      return prep;
    },
    // Stage the rows the caller passes (already sliced
    // from the resume offset), in the house chunks of 500,
    // checkpointing per chunk.
    async stageRows(items, sourceDate) {
      const CHUNK = 500;
      const chunks = Math.ceil(items.length / CHUNK);
      const stageTally = progress?.tally({
        label: "stage",
        total: chunks,
        every: 10,
        unit: "chunks",
      });
      const stageWatch = createBatchWatch();
      let chunkIndex = 0;
      for (let at = 0; at < items.length; at += CHUNK) {
        const started = Date.now();
        const chunk = items.slice(at, at + CHUNK);
        const values = [];
        const params = [];
        const base = resume.takeSeq(chunk.length);
        chunk.forEach((item, i) => {
          const b = i * 7;
          values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`);
          params.push(
            item.councilName,
            item.organisationEntity,
            item.localAuthorityDistrict,
            item.organisationName || null,
            SOURCE_ORGANISATION_BRIDGE,
            sourceDate,
            base + i,
          );
        });
        await client.query(
          `INSERT INTO organisation_bridge_stage (council_name, organisation_entity, local_authority_district, organisation_name, source_name, source_date, seq)
           VALUES ${values.join(",")}`,
          params,
        );
        staged += chunk.length;
        await resume.checkpoint({
          edition,
          expected,
          nextStartIndex: staged,
          read: staged,
          filed: staged,
          unit: "rows",
        });
        lastNote = resume.resumeNote();
        chunkIndex += 1;
        const { tookMs, averageMs, slow } = stageWatch.observe(Date.now() - started);
        stageTally?.tick(chunkIndex);
        progress?.heartbeat({ stage: "stage", done: chunkIndex, total: chunks });
        if (slow) {
          progress?.warning({
            what: "stage chunk duration",
            value: `chunk ${chunkIndex} took ${formatDuration(tookMs)}`,
            threshold: `3x recent average ${formatDuration(averageMs)}`,
          });
        }
      }
      stageTally?.finish(chunks);
    },
    // Count-check the staged rows, then swap the table in
    // one transaction and verify the filed count. Staging +
    // checkpoint go together after a successful swap.
    async finishFiling(expectedFiled, sourceDate) {
      try {
        const stagedRes = await client.query(
          "SELECT count(*)::int AS n FROM organisation_bridge_stage",
        );
        if (stagedRes.rows[0].n !== expectedFiled)
          throw new Error("the staged row count does not match — rolling back");
        progress?.stage(`filing · staged count verified · ${formatCount(expectedFiled)} rows`);
        // BUG-412: the pre-filing disk gate — measure what
        // this filing will cost against the disk before the
        // swap starts. A refusal throws DiskGateRefusal and
        // leaves staging + checkpoint standing; nothing live
        // is touched.
        await resume.checkDiskGate();
        await client.query("BEGIN");
        try {
          await client.query("DELETE FROM organisation_bridge");
          progress?.stage("filing · live rows deleted");
          progress?.stage(
            `filing · copying ${formatCount(expectedFiled)} rows into organisation_bridge`,
          );
          await withFilingPulse(
            progress,
            {
              stage: `filing · copying ${formatCount(expectedFiled)} rows into organisation_bridge`,
            },
            () =>
              client.query(
                `INSERT INTO organisation_bridge (council_name, organisation_entity, local_authority_district, organisation_name, source_name, source_date, loaded_at)
             SELECT council_name, organisation_entity, local_authority_district, organisation_name, source_name, source_date, loaded_at FROM organisation_bridge_stage`,
              ),
          );
          progress?.stage(`filing · copy done · ${formatCount(expectedFiled)} rows`);
          const filedCount = await client.query(
            "SELECT count(*)::int AS n FROM organisation_bridge",
          );
          if (filedCount.rows[0].n !== expectedFiled)
            throw new Error("the filed row count does not match — rolling back");
          progress?.stage(`filing · filed count verified · ${formatCount(expectedFiled)} rows`);
          await client.query("COMMIT");
          progress?.stage(`filing · swap committed · ${formatCount(expectedFiled)} rows live`);
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
        await resume.clear();
        lastNote = "the start (nothing staged yet)";
      } finally {
        if (ownsClient) await client.end().catch(() => {});
      }
    },
    async abortFiling() {
      // The staging + checkpoint STAY: they are the next
      // run's resume point.
      if (ownsClient) await client.end().catch(() => {});
    },
  };
}

// The edition for a run: the retrieval date plus a hash of
// the file text — the file carries no edition date, so the
// date guards a next-day resume (staged rows would
// otherwise carry mixed source_dates) and the hash guards
// a same-day republication.
export function bridgeEdition(sourceDate, text) {
  return `${sourceDate}:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

const CONSUMED = [
  "entity",
  "name",
  "organisation-entity",
  "reference",
  "local-authority-district",
  "end-date",
  "entry-date",
];

async function main() {
  const startedAt = Date.now();
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  // BUG-368: resume from the last checkpointed chunk instead
  // of restarting; with no checkpoint this is a fresh start.
  const restart = args.includes("--restart");
  const fileAt = args.indexOf("--file");
  const fixtureMode = fileAt !== -1;
  const fixtureDir = fixtureMode ? args[fileAt + 1] : null;
  // BUG-265: one logger for the run — the process tally and
  // the staging tally below.
  const progress = createProgressLogger({ name: "load-organisation-bridge" });

  let text;
  let sourceDate;
  let ladNameByCode;
  let processed;
  try {
    progress.stage("reading the local-authority file");
    if (fixtureMode) {
      text = await readFile(join(fixtureDir, "local-authority.csv"), "utf8");
      sourceDate = JSON.parse(await readFile(join(fixtureDir, "fixture.json"), "utf8")).captured;
      const ladRows = parseCsv(await readFile(join(fixtureDir, "lad-names.csv"), "utf8"));
      ladNameByCode = new Map(ladRows.map((r) => [r.code, r.name]));
    } else {
      text = await fetchText(FILE_URL, "the local-authority download");
      sourceDate = new Date().toISOString().slice(0, 10);
      // The LAD names come from the current ONSPD edition —
      // the same lookup the postcodes loader files the
      // directory council name from. The download is cached
      // in the machine's temp dir per edition, so a run
      // straight after the postcodes loader reuses it.
      const edition = await resolveLatestEdition();
      progress.stage(`reading the ONSPD LAD names (${edition.editionLabel})`);
      const zipPath = await downloadEdition(edition);
      const lookups = await loadLookups({ kind: "zip", path: zipPath });
      ladNameByCode = lookups.LAD;
    }

    const rows = parseCsv(text);
    if (rows.length === 0)
      throw new Error("contract failure: the local-authority file has no rows");
    for (const header of CONSUMED) {
      if (!(header in rows[0]))
        throw new Error(`contract failure: the local-authority file no longer carries "${header}"`);
    }

    processed = processBridge(rows, ladNameByCode, { progress });
    checkGolden(processed, fixtureMode);
  } catch (error) {
    progress.failed({
      stage: "read",
      filed: 0,
      error,
      resume: "re-run the loader from the start (nothing is filed)",
    });
    throw error;
  }

  const summary = () =>
    `load-organisation-bridge · planning.data.gov.uk file retrieved ${sourceDate} · ` +
    `${formatCount(processed.filed.length)} bridge rows (${formatCount(processed.total - processed.ended)} current of ${formatCount(processed.total)} in file · ${formatCount(processed.ended)} ended excluded · ${formatCount(processed.notDistrict)} not districts excluded)`;

  if (verifyOnly) {
    console.log(`${summary()} · golden councils OK (verify only, nothing filed)`);
    return;
  }
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is not set — filing requires a database");

  // BUG-368: the filing is resumable — the edition is the
  // retrieval date plus a hash of the file text, so a kill
  // mid-stage resumes from the last checkpointed chunk
  // instead of re-staging the whole file.
  const filer = await beginFiling(progress, { restart });
  const edition = bridgeEdition(sourceDate, text);
  try {
    const prep = await filer.prepareResume(edition, processed.filed.length);
    const startOffset = prep.resumed ? prep.checkpoint.next_start_index : 0;
    progress.stage(`filing ${formatCount(processed.filed.length)} bridge rows`);
    await filer.stageRows(processed.filed.slice(startOffset), sourceDate);
    progress.stage(
      `swap started — filing ${formatCount(processed.filed.length)} staged rows into organisation_bridge`,
    );
    await filer.finishFiling(processed.filed.length, sourceDate);
  } catch (error) {
    // BUG-412: a gate refusal is not a filing failure —
    // nothing was filed and the staging + checkpoint stand
    // for the next run. Skip the failure line (and the
    // watch's auto-resume budget) but keep the cleanup.
    if (isDiskGateRefusal(error)) {
      await filer.abortFiling();
      throw error;
    }
    progress.failed({
      stage: "filing",
      filed: filer.filedSoFar(),
      total: processed.filed.length,
      error,
      resume: filer.resumeNote(),
    });
    await filer.abortFiling();
    throw error;
  }
  console.log(
    `${summary()} · golden councils OK · ${Math.round((Date.now() - startedAt) / 1000)}s`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // BUG-412: a gate refusal is not a failure — its own
    // line (no "FAILED") and its own exit code, so the
    // progress watch does not count it toward the resume
    // guard.
    if (isDiskGateRefusal(error)) {
      console.error(`load-organisation-bridge disk gate refused: ${error.message}`);
      process.exitCode = DISK_GATE_REFUSAL_EXIT_CODE;
      return;
    }
    console.error(`load-organisation-bridge FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
