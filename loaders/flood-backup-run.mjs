// Step 6 backup-copy runner (3 Dec 2026). Run detached by the
// flood loader after a successful swap — never by hand in
// production — or directly for a manual copy:
//
//   node loaders/flood-backup-run.mjs --table flood_layers [--dir /home/ubuntu/cmnh-backups]
//
// Exits 0 when the copy is done or skipped (a skip is a loud
// log line, not a failure), 1 when the copy failed (the old
// copy is kept). Logs to stdout and to <dir>/<table>.backup.log.
// The database is read-only here: pg_dump reads the live table
// and pg_restore -l only lists the archive — no live table is
// ever written.

import { appendFileSync, mkdirSync } from "node:fs";
import {
  BACKUP_DIR_DEFAULT,
  BACKUP_TABLES,
  backupLogPath,
  isBackupTable,
  runBackupCopy,
} from "./flood-backup.mjs";

function parseArgs(argv) {
  const out = { table: null, dir: BACKUP_DIR_DEFAULT };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--table" && argv[i + 1]) out.table = argv[++i];
    else if (argv[i] === "--dir" && argv[i + 1]) out.dir = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") out.help = true;
  }
  return out;
}

function usage() {
  return (
    "usage: node loaders/flood-backup-run.mjs --table <flood_layers|flood_climate_layers> [--dir <backup dir>]\n" +
    `tables: ${BACKUP_TABLES.join(", ")}\n` +
    `default dir: ${BACKUP_DIR_DEFAULT}`
  );
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.table) {
  console.log(usage());
  process.exit(args.help ? 0 : 2);
}
if (!isBackupTable(args.table)) {
  console.error(
    `backup copy · ${args.table} is not a backup table (tables: ${BACKUP_TABLES.join(", ")})`,
  );
  process.exit(2);
}

mkdirSync(args.dir, { recursive: true });
const logFile = backupLogPath(args.dir, args.table);
const log = (line) => {
  const stamped = `${new Date().toISOString()} backup · ${line}`;
  console.log(stamped);
  try {
    appendFileSync(logFile, `${stamped}\n`);
  } catch {
    // stdout already carries it; a missing log file is not fatal.
  }
};

const result = await runBackupCopy({ table: args.table, dir: args.dir, log });
if (result.status === "failed") {
  log(`backup copy · ${args.table} · FAILED — ${result.reason} · old copy kept`);
  process.exit(1);
}
process.exit(0);
