// Reconcile the loader run record (Dec 2026 refresh audit, item 1).
//
// The problem: the run record (loader_run_items) holds only the
// 17 Nov 2026 seed successes, while the national preloads filed
// through December — the monthly runner judges due-ness from
// the record, so on 5 Jan 2027 it would treat every quarterly
// loader as due and re-file months of work it already holds.
// This script compares the record against what the live tables
// actually hold (each loader's own last-filing evidence) and,
// on --write, inserts one reconciliation run whose items carry
// the true last-success dates for the loaders that moved. The
// runner then judges due-ness from the truth.
//
//   node loaders/reconcile-run-record.mjs
//     Dry run (the default): print the table and the 5 Jan /
//     5 Feb due-ness verdicts under the record and under the
//     reconciliation. Writes nothing.
//   node loaders/reconcile-run-record.mjs --write
//     Insert the reconciliation run and the changed items.
//     Idempotent: run it again and it finds no changes, so it
//     writes nothing.
//   node loaders/reconcile-run-record.mjs --on 2027-01-05 --and 2027-02-05
//     Judge due-ness on those two run dates instead of the
//     next two 5ths of a month.
//
// SAFETY: this is the only writer of the run record besides
// the runner itself, and it writes only loader_runs /
// loader_run_items rows — never a data table. --write is a
// founder-approved follow-up: the dry run's list goes to him
// first. Every evidence query below is a read-only aggregate
// (a max() over one table), so the dry run is safe to run
// any time. A loader whose evidence is older than the record
// is left alone and flagged — the record never moves
// backwards. A loader with no evidence keeps its record.

import pg from "pg";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { LOADER_SCHEDULE, dueDecision, thresholdDaysFor } from "./run-loaders.mjs";

const DAY = 86400000;

// --- the evidence ----------------------------------------------------
//
// One entry per loader: how to read its actual last filing from
// the live tables. `sql` returns one row with a `last` column
// (a timestamp, or null when the table is empty); `source` names
// the evidence in the dry-run table so a human can check it.
// A loader with no entry has no filing-time evidence — its
// record stands, and the dry run says so.
//
// The dates below are the live-DB evidence gathered 9 Dec 2026
// (all UTC); the queries, not these dates, are the authority —
// re-run the dry run and it reads today's truth.

export const RECONCILE_EVIDENCE = {
  "load-crime-national": {
    sql: "SELECT max(loaded_at) AS last FROM crime_national_months",
    source: "crime_national_months.loaded_at",
  },
  "load-schools": {
    sql: "SELECT max(loaded_at) AS last FROM schools",
    source: "schools.loaded_at",
  },
  "load-health": {
    sql: "SELECT max(loaded_at) AS last FROM health_points",
    source: "health_points.loaded_at",
  },
  "load-nurseries": {
    sql: "SELECT max(loaded_at) AS last FROM nurseries",
    source: "nurseries.loaded_at",
  },
  "load-planning-areas": {
    sql: "SELECT max(loaded_at) AS last FROM planning_layers WHERE constraint_type IN ('conservation_area','article_4_area')",
    source: "planning_layers.loaded_at (conservation_area, article_4_area)",
  },
  "load-green-belt": {
    sql: "SELECT max(loaded_at) AS last FROM planning_layers WHERE constraint_type = 'green_belt'",
    source: "planning_layers.loaded_at (green_belt)",
  },
  "load-heritage": {
    sql: "SELECT max(loaded_at) AS last FROM listed_buildings",
    source: "listed_buildings.loaded_at",
  },
  "load-brownfield": {
    sql: "SELECT max(loaded_at) AS last FROM brownfield_sites",
    source: "brownfield_sites.loaded_at",
  },
  "load-organisation-bridge": {
    sql: "SELECT max(loaded_at) AS last FROM organisation_bridge",
    source: "organisation_bridge.loaded_at",
  },
  "load-built-up-areas": {
    sql: "SELECT max(loaded_at) AS last FROM planning_layers WHERE constraint_type = 'built_up_area'",
    source: "planning_layers.loaded_at (built_up_area)",
  },
  "load-aqma": {
    sql: "SELECT max(loaded_at) AS last FROM planning_layers WHERE constraint_type = 'aqma'",
    source: "planning_layers.loaded_at (aqma)",
  },
  "load-charging-zones": {
    sql: "SELECT max(loaded_at) AS last FROM charging_zones",
    source: "charging_zones.loaded_at",
  },
  "load-nature-designations": {
    sql: "SELECT max(loaded_at) AS last FROM planning_layers WHERE constraint_type IN ('sssi','sac','spa','ramsar','ancient_woodland')",
    source: "planning_layers.loaded_at (sssi, sac, spa, ramsar, ancient_woodland)",
  },
  "load-priority-habitats": {
    sql: "SELECT max(loaded_at) AS last FROM planning_layers WHERE constraint_type = 'priority_habitat'",
    source: "planning_layers.loaded_at (priority_habitat)",
  },
  "load-flood-zones": {
    sql: "SELECT max(loaded_at) AS last FROM flood_layers WHERE layer_type = 'flood_zone'",
    source: "flood_layers.loaded_at (flood_zone)",
  },
  "load-flood-rivers-sea": {
    sql: "SELECT max(loaded_at) AS last FROM flood_layers WHERE layer_type = 'rofrs'",
    source: "flood_layers.loaded_at (rofrs)",
  },
  "load-flood-surface-water": {
    sql: "SELECT max(loaded_at) AS last FROM flood_layers WHERE layer_type = 'rofsw'",
    source: "flood_layers.loaded_at (rofsw)",
  },
  "load-flood-defences": {
    sql: "SELECT max(loaded_at) AS last FROM flood_defences",
    source: "flood_defences.loaded_at",
  },
  "load-flood-rivers-sea-climate": {
    sql: "SELECT max(loaded_at) AS last FROM flood_climate_layers WHERE layer_type = 'rofrs_cc'",
    source: "flood_climate_layers.loaded_at (rofrs_cc)",
  },
  "load-flood-surface-water-climate": {
    sql: "SELECT max(loaded_at) AS last FROM flood_climate_layers WHERE layer_type = 'rofsw_cc'",
    source: "flood_climate_layers.loaded_at (rofsw_cc)",
  },
  "load-transport": {
    sql: "SELECT max(loaded_at) AS last FROM transport_stops",
    source: "transport_stops.loaded_at",
  },
  "load-osm-places": {
    sql: "SELECT max(loaded_at) AS last FROM osm_points",
    source: "osm_points.loaded_at",
  },
  "load-streets": {
    sql: "SELECT max(loaded_at) AS last FROM street_lines",
    source: "street_lines.loaded_at",
  },
  "load-os-greenspace": {
    sql: "SELECT max(loaded_at) AS last FROM greenspace_points",
    source: "greenspace_points.loaded_at",
  },
  "load-ev-chargers": {
    sql: "SELECT max(loaded_at) AS last FROM ev_points",
    source: "ev_points.loaded_at",
  },
  "load-tribunal-building-safety": {
    sql: "SELECT max(retrieved_at) AS last FROM tribunal_building_safety_decisions",
    source: "tribunal_building_safety_decisions.retrieved_at",
  },
  "load-census": {
    sql: "SELECT max(loaded_at) AS last FROM census_stats",
    source: "census_stats.loaded_at",
  },
  "load-lsoa-bases": {
    sql: "SELECT max(loaded_at) AS last FROM lsoa_bases",
    source: "lsoa_bases.loaded_at",
  },
  "load-council-tax": {
    sql: "SELECT max(loaded_at) AS last FROM council_tax_charges",
    source: "council_tax_charges.loaded_at",
  },
  "load-claimant-count": {
    sql: "SELECT max(loaded_at) AS last FROM benefits_stats WHERE series = 'claimant_count'",
    source: "benefits_stats.loaded_at (claimant_count)",
  },
  "load-dwp-uc": {
    sql: "SELECT max(loaded_at) AS last FROM benefits_stats WHERE series IN ('uc_people','uc_households')",
    source: "benefits_stats.loaded_at (uc_people, uc_households)",
  },
  "load-company-ownership": {
    sql: "SELECT max(retrieved_at) AS last FROM (SELECT retrieved_at FROM company_titles UNION ALL SELECT retrieved_at FROM company_snapshots) s",
    source: "company_titles / company_snapshots.retrieved_at",
  },
  "load-imd": {
    sql: "SELECT max(loaded_at) AS last FROM neighbourhood_stats",
    source: "neighbourhood_stats.loaded_at",
  },
  "load-air-quality": {
    sql: "SELECT max(loaded_at) AS last FROM air_grid",
    source: "air_grid.loaded_at",
  },
  "load-pollution-inventory": {
    sql: "SELECT max(loaded_at) AS last FROM industrial_sites",
    source: "industrial_sites.loaded_at",
  },
  "load-school-destinations": {
    sql: "SELECT max(loaded_at) AS last FROM school_destinations",
    source: "school_destinations.loaded_at",
  },
  "load-pvgis": {
    sql: "SELECT max(loaded_at) AS last FROM solar_grid",
    source: "solar_grid.loaded_at",
  },
  "load-noise": {
    sql: "SELECT max(loaded_at) AS last FROM noise_summary",
    source: "noise_summary.loaded_at",
  },
};

// Loaders with no filing-time evidence. Their record stands —
// the reason is named so the dry run is honest about it:
//   load-postcodes — the postcode directory's source is the
//     ONSPD edition (2026-08-01); no table carries a filing
//     time. The record's 17 Nov seed date stands.
//   load-sold-prices — price_paid carries no filing time; the
//     record's 30 Nov success stands (the register is filed
//     by the sold-prices cron, not the monthly run).
//   load-crime / load-epc — answers merged into
//     postcode_cache carry no per-loader filing time.
//   load-broadband / load-mobile — answers merged into
//     postcode_cache carry no per-loader filing time.
//   load-picking-index — the picking index carries no
//     timestamp columns (the sales edition is a file date,
//     the EPC edition 2026-12-06 — suggestive only).
//   load-epc-index — picking_epc_extract carries no
//     timestamp columns at all.
export const RECONCILE_NO_EVIDENCE = {
  "load-postcodes":
    "no filing-time evidence (ONSPD edition 2026-08-01; no table carries a filing time)",
  "load-sold-prices": "no filing-time evidence (price_paid carries no filing time)",
  "load-crime": "no filing-time evidence (answers merged into postcode_cache)",
  "load-epc": "no filing-time evidence (answers merged into postcode_cache)",
  "load-broadband": "no filing-time evidence (answers merged into postcode_cache)",
  "load-mobile": "no filing-time evidence (answers merged into postcode_cache)",
  "load-picking-index":
    "no filing-time evidence (no timestamp columns; EPC edition 2026-12-06 suggestive only)",
  "load-epc-index": "no filing-time evidence (picking_epc_extract carries no timestamp columns)",
};

// The first-live-run risks the 5 Jan run carries, named here so
// the dry run prints them next to the due-ness table instead of
// burying them in a report. Each is a live-state check, run
// against the same database:
//   load-dwp-uc — no args is the full 4–8h national pull with
//     checkpoint resume; under the runner's 30-minute timeout
//     it is killed and recorded FAILED. It is fast only after
//     the standalone national load completes. The check: the
//     UC rows in benefits_stats are still the golden-only
//     seed (15 rows) until that load runs.
//   load-company-ownership — the live pass is marked
//     "operator (live) pass" in its own header and downloads
//     ~316 MB of CCOD; the schedule says monthly. A 5 Jan run
//     will very likely time it out. It is also GATED on HMLR
//     plus the founder's go. The check: the company tables
//     still hold only the seed rows until that pass runs.
//   load-claimant-count — the national pull's duration is
//     unmeasured (71,344 rows a month × 2 months via Nomis),
//     so a 5 Jan run is the first measurement; watch it.
export const FIRST_RUN_RISKS = [
  {
    item: "load-dwp-uc",
    sql: "SELECT count(*)::int AS n FROM benefits_stats WHERE series LIKE 'uc%'",
    check: (n) =>
      n <= 100
        ? `national load has NOT run yet (only ${n} UC rows — golden-only seed) — a 5 Jan run is the full 4–8h national pull under a 30-minute timeout: it will be killed and recorded FAILED`
        : `national load has run (${n} UC rows) — the monthly pass is incremental`,
    note: "the standalone national load (checkpoint resume) must complete first, or the 5 Jan item must be excluded",
  },
  {
    item: "load-company-ownership",
    sql: "SELECT count(*)::int AS n FROM company_titles",
    check: (n) =>
      n <= 100
        ? `live pass has NOT run yet (only ${n} company titles — seed) — a 5 Jan run downloads ~316 MB of CCOD under a 30-minute timeout and will very likely time out; also GATED on HMLR + the founder's go`
        : `live pass has run (${n} company titles) — the monthly pass is a re-file`,
    note: "the header marks this an operator (live) pass; the schedule says monthly — the contradiction needs a founder ruling, not a code change",
  },
  {
    item: "load-claimant-count",
    sql: "SELECT max(loaded_at) AS last FROM benefits_stats WHERE series = 'claimant_count'",
    check: (last) =>
      last
        ? `last filed ${fmtDate(last)} — the national pull's duration is unmeasured (71,344 rows a month × 2 months via Nomis); a 5 Jan run is the first measurement, watch it`
        : "never filed — the national pull's duration is unmeasured; a 5 Jan run is the first measurement, watch it",
    note: "watch the first run's duration; no timeout change without a measurement",
  },
];

// --- the pure reconciliation (unit-tested) --------------------------
//
// `recorded` and `evidence` are maps of loader item → ISO date
// (or null). `runDates` are the two run dates to judge due-ness
// on. Returns one row per registered loader: the recorded date,
// the actual date (the evidence, when it is newer than the
// record — the record never moves backwards), whether the item
// changes, and the due-ness verdicts under the record and under
// the reconciliation for each run date.

export function reconcilePlan(recorded, evidence, runDates) {
  const rows = [];
  for (const entry of LOADER_SCHEDULE) {
    const item = entry.item;
    const recordedLast = recorded[item] ?? null;
    const evidenceLast = evidence[item] ?? null;
    let actual = recordedLast;
    let change = "stands";
    if (evidenceLast && (!recordedLast || new Date(evidenceLast) > new Date(recordedLast))) {
      actual = evidenceLast;
      change = "moves";
    } else if (evidenceLast && recordedLast && new Date(evidenceLast) < new Date(recordedLast)) {
      change = "evidence-older";
    } else if (!evidenceLast) {
      change = "no-evidence";
    }
    const threshold = thresholdDaysFor(item);
    const verdicts = runDates.map((runDate) => {
      if (threshold === null) return { dueRecorded: null, dueReconciled: null };
      return {
        dueRecorded: dueDecision(recordedLast, threshold, runDate).due,
        dueReconciled: dueDecision(actual, threshold, runDate).due,
      };
    });
    rows.push({ item, recorded: recordedLast, actual, change, verdicts });
  }
  return rows;
}

export function fmtDate(iso) {
  if (!iso) return "never";
  const d = new Date(iso);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function nextFifths(from = new Date()) {
  const out = [];
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 5, 3, 0, 0));
  if (d <= from) d.setUTCMonth(d.getUTCMonth() + 1);
  out.push(d);
  const d2 = new Date(d);
  d2.setUTCMonth(d2.getUTCMonth() + 1);
  out.push(d2);
  return out;
}

function parseDates(args) {
  const onAt = args.indexOf("--on");
  const andAt = args.indexOf("--and");
  if (onAt === -1 && andAt === -1) return nextFifths();
  if (onAt === -1 || andAt === -1) throw new Error("--on and --and go together");
  const first = new Date(`${args[onAt + 1]}T03:00:00Z`);
  const second = new Date(`${args[andAt + 1]}T03:00:00Z`);
  if (Number.isNaN(first.getTime()) || Number.isNaN(second.getTime()))
    throw new Error("--on / --and need YYYY-MM-DD dates");
  return [first, second];
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const runDates = parseDates(args);
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const recordedRes = await client.query(
      `SELECT item, max(finished_at) AS last FROM loader_run_items WHERE status = 'succeeded' GROUP BY item`,
    );
    const recorded = {};
    for (const row of recordedRes.rows) recorded[row.item] = row.last?.toISOString() ?? null;

    const evidence = {};
    for (const [item, { sql }] of Object.entries(RECONCILE_EVIDENCE)) {
      const res = await client.query(sql);
      evidence[item] = res.rows[0]?.last?.toISOString() ?? null;
    }

    const rows = reconcilePlan(recorded, evidence, runDates);
    const changed = rows.filter((r) => r.change === "moves");
    const older = rows.filter((r) => r.change === "evidence-older");

    const [first, second] = runDates;
    console.log(`Reconcile the loader run record — dry run${write ? " (writing)" : ""}`);
    console.log(
      `Run dates judged: ${fmtDate(first.toISOString())} and ${fmtDate(second.toISOString())} (03:00 UTC).`,
    );
    console.log("");
    console.log(
      "loader                      recorded    actual      change          due 1st / due 2nd",
    );
    for (const row of rows) {
      const due = (v) => (v === null ? "  —  " : v ? " due " : "  —  ");
      const v0 = row.verdicts[0];
      const v1 = row.verdicts[1];
      const dueCell =
        v0.dueRecorded === null
          ? "gated/operator — no due-ness"
          : `${due(v0.dueRecorded)}→${due(v0.dueReconciled)} / ${due(v1.dueRecorded)}→${due(v1.dueReconciled)}`;
      console.log(
        `${row.item.padEnd(27)} ${fmtDate(row.recorded).padEnd(11)} ${fmtDate(row.actual).padEnd(11)} ${row.change.padEnd(15)} ${dueCell}`,
      );
    }
    console.log("");
    console.log(
      `${changed.length} loader${changed.length === 1 ? "" : "s"} move; ${older.length} where the evidence is older than the record (left alone); ${rows.filter((r) => r.change === "no-evidence").length} with no evidence (record stands).`,
    );
    for (const row of older) {
      console.log(
        `  ${row.item}: evidence ${fmtDate(evidence[row.item])} is older than the recorded ${fmtDate(row.recorded)} — left alone`,
      );
    }
    for (const [item, reason] of Object.entries(RECONCILE_NO_EVIDENCE)) {
      console.log(`  ${item}: ${reason}`);
    }
    const flips = rows.filter((r) =>
      r.verdicts.some((v) => v.dueRecorded !== null && v.dueRecorded !== v.dueReconciled),
    );
    console.log("");
    if (flips.length === 0) {
      console.log(
        `Due-ness is UNCHANGED on both run dates: the ${fmtDate(first.toISOString())} run picks up the same loaders under the record and under the reconciliation.`,
      );
    } else {
      console.log("Due-ness CHANGES on a judged run date (recorded → reconciled):");
      for (const row of flips) {
        const [v0, v1] = row.verdicts;
        console.log(
          `  ${row.item}: ${fmtDate(first.toISOString())} ${v0.dueRecorded ? "due" : "not due"} → ${v0.dueReconciled ? "due" : "not due"}; ${fmtDate(second.toISOString())} ${v1.dueRecorded ? "due" : "not due"} → ${v1.dueReconciled ? "due" : "not due"}`,
        );
      }
    }
    console.log("");
    console.log("First-live-run risks on the next monthly run:");
    for (const risk of FIRST_RUN_RISKS) {
      const res = await client.query(risk.sql);
      const value = res.rows[0]?.n ?? res.rows[0]?.last ?? null;
      console.log(`  ${risk.item}: ${risk.check(value)}`);
      console.log(`    ${risk.note}`);
    }

    if (!write) {
      console.log("");
      console.log(
        "Dry run only — nothing was written. Re-run with --write after the founder approves this list.",
      );
      return;
    }
    if (changed.length === 0) {
      console.log("");
      console.log("Nothing to write — the record already matches the evidence.");
      return;
    }
    const runId = randomUUID();
    await client.query(
      `INSERT INTO loader_runs (id, kind, environment, trigger_source, status, started_at, finished_at)
       VALUES ($1,'reconciliation','local','manual-reconciliation','succeeded',$2,$2)`,
      [runId, new Date()],
    );
    for (const row of changed) {
      await client.query(
        `INSERT INTO loader_run_items (run_id, item, mode, status, started_at, finished_at, duration_ms, log_line)
         VALUES ($1,$2,'live','succeeded',$3,$3,0,$4)`,
        [
          runId,
          row.item,
          row.actual,
          `reconciled — last filed ${fmtDate(row.actual)} per ${RECONCILE_EVIDENCE[row.item].source}; recorded last success was ${fmtDate(row.recorded)}`,
        ],
      );
    }
    console.log("");
    console.log(
      `Wrote reconciliation run ${runId}: ${changed.length} item(s). Re-run the dry run to confirm no changes remain.`,
    );
  } finally {
    await client.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`reconcile-run-record FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
