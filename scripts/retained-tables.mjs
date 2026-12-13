// The retained-copies command (the safety build,
// 13 Dec 2026): list the held copies, flip the site
// back to one, or drop one once the new register has
// proved good.
//
//   node scripts/retained-tables.mjs status
//   node scripts/retained-tables.mjs flip-back --table price_paid_retained_20261213_100000_ab12
//   node scripts/retained-tables.mjs drop --table price_paid_retained_20261213_100000_ab12
//
// The flip-back restores the retained copy in one
// transaction (TRUNCATE + re-insert for a whole retain;
// delete-by-guids + re-insert for a rows retain) with
// a count check, then the flip-back's sold-prices
// bookkeeping follows (the run items for the flipped
// edition are marked rolled-back, the no-sale stamps
// are re-run, and the district summaries and filed
// counties are refreshed) — and the copy is dropped
// only after the restore lands. A copy retained for a
// filing that never landed is refused: there is
// nothing to flip back to, so drop it instead.
//
// Connects by DATABASE_URL, like the loaders' mains.
// Never run against the play database except as the
// rehearsed flip-back — the rehearsal runs on the
// local database spike / a throwaway database.

import pg from "pg";

import { dropRetained, flipBack, listRetained } from "../loaders/retain-swap.mjs";

const LIVE_TABLE = "price_paid";
const NO_SALE_STAMP_ORDER = "stampNoSalePostcodes";

function usage() {
  console.error(
    "usage: node scripts/retained-tables.mjs <status|flip-back|drop> [--table <retained_name>] [--edition <YYYY-MM-DD>] [--mode <national|update|legacy>]",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const args = { command: argv[0] ?? null, table: null, edition: null, mode: null };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--table" && argv[i + 1]) args.table = argv[i + 1];
    if (argv[i] === "--edition" && argv[i + 1]) args.edition = argv[i + 1];
    if (argv[i] === "--mode" && argv[i + 1]) args.mode = argv[i + 1];
  }
  return args;
}

// The flip-back's sold-prices bookkeeping: the flipped
// edition's run items are marked rolled-back (so the
// last-applied-edition check falls back to the restored
// edition), the no-sale stamps are re-run for the
// restored edition (the live table's latest source
// date after the restore), and the district summaries
// and filed counties are refreshed — the same
// refreshers the loader runs after a filing lands.
// The rollback itself is stamped in the run log.
async function flipBackBookkeeping(client, { flippedEdition, kind, mode = null }) {
  const startedAt = new Date();
  const { stampNoSalePostcodes, writeRunStamp } = await import("../loaders/load-sold-prices.mjs");
  const { refreshDistrictSummaries } = await import("../loaders/district-summaries.mjs");
  const { refreshFiledCounties } = await import("../loaders/filed-counties.mjs");
  if (flippedEdition) {
    const { rowCount: marked } = await client.query(
      `UPDATE loader_run_items SET status = 'rolled-back'
        WHERE item = 'load-sold-prices' AND status = 'succeeded' AND source_date = $1`,
      [flippedEdition],
    );
    console.log(`retained: marked ${marked} run items rolled-back for edition ${flippedEdition}`);
  }
  const { rows } = await client.query(
    `SELECT max(source_date)::text AS edition FROM ${LIVE_TABLE}`,
  );
  const restoredEdition = rows[0]?.edition;
  if (restoredEdition) {
    const stamped = await stampNoSalePostcodes(client, restoredEdition);
    console.log(
      `retained: re-stamped ${stamped} no-sale postcodes for restored edition ${restoredEdition}`,
    );
  }
  await refreshDistrictSummaries(client);
  await refreshFiledCounties(client);
  console.log("retained: refreshed district summaries and filed counties");
  await writeRunStamp(client, {
    mode: mode ?? (kind === "rows" ? "update" : "national"),
    status: "rolled-back",
    startedAt,
    sourceDate: flippedEdition ?? null,
    logLine: `flip-back to ${restoredEdition ?? "the retained copy"}`,
    errorMessage: null,
  });
}

async function main() {
  const { command, table, edition, mode } = parseArgs(process.argv.slice(2));
  if (!command || !["status", "flip-back", "drop"].includes(command)) usage();
  if ((command === "flip-back" || command === "drop") && !table) usage();
  if (mode && !["national", "update", "legacy"].includes(mode)) usage();

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("retained: DATABASE_URL is not set");
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    if (command === "status") {
      const rows = await listRetained(client);
      if (rows.length === 0) {
        console.log("retained: no retained copies");
        return;
      }
      for (const row of rows) {
        console.log(
          `${row.status.padEnd(9)} ${row.retained_name}  live=${row.live_table} kind=${row.kind} edition=${row.edition ?? "-"} landed=${row.landed} created=${row.created_at.toISOString()}`,
        );
      }
      return;
    }
    if (command === "drop") {
      const { liveTable } = await dropRetained(client, table, { clearedBy: "retained-tables.mjs" });
      console.log(`retained: dropped ${table} (live table ${liveTable})`);
      return;
    }
    // flip-back: restore, then the sold-prices
    // bookkeeping, then drop the copy.
    const restored = await flipBack(client, table);
    console.log(
      `retained: restored ${restored.restoredRows} rows into ${restored.liveTable} from ${table} (edition ${restored.edition ?? "-"})`,
    );
    await flipBackBookkeeping(client, {
      flippedEdition: edition ?? restored.edition,
      kind: restored.kind,
      mode,
    });
    await dropRetained(client, table, {
      clearedBy: "retained-tables.mjs flip-back",
      status: "restored",
    });
    console.log(`retained: dropped ${table} after the restore`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(`retained: ${error.message}`);
  process.exit(1);
});
