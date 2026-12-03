#!/usr/bin/env node
// Step 6 restore rehearsal (3 Dec 2026).
//
// Proves the backup copy is actually restorable: pg_dump
// flood_climate_layers (the smaller flood table) to a file in
// the real backup directory, restore it into a brand new
// scratch database, verify the row count matches live, then
// drop the scratch database and delete the dump.
//
// Read-only against live data: the dump only reads, the restore
// goes only to the scratch database. Nothing live is touched.
//
// Run ON the play server, where docker is available:
//   node scripts/flood-backup-rehearsal.mjs
//
// Exit 0 when the scratch count matches live, 1 otherwise.
// The scratch database and the dump file are removed in a
// finally block, so a failed rehearsal leaves nothing behind.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";

const CONTAINER = process.env.BACKUP_CONTAINER ?? "cmnh-db";
const DB_USER = process.env.BACKUP_DB_USER ?? "cmnh";
const DB_NAME = process.env.BACKUP_DB_NAME ?? "check_my_next_home";
const TABLE = "flood_climate_layers";
const SCRATCH_DB = "cmnh_backup_rehearsal";
const BACKUP_DIR = process.env.BACKUP_DIR ?? "/home/ubuntu/cmnh-backups";
const DUMP_PATH = join(BACKUP_DIR, `rehearsal-${process.pid}.dump`);

const log = (line) => console.log(`[rehearsal] ${line}`);

// Run a command and collect its stdout; throws on a non-zero exit.
function run(label, cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`${label} failed (exit ${code}): ${(err || out).trim()}`));
      } else {
        resolve(out.trim());
      }
    });
  });
}

const docker = (args) => run("docker", "docker", ["exec", CONTAINER, ...args]);
const dockerIn = (args) => spawn("docker", ["exec", "-i", CONTAINER, ...args]);
const psql = (db, sql) =>
  docker([
    "psql",
    "-U",
    DB_USER,
    "-d",
    db,
    "--set",
    "statement_timeout=600000",
    "-v",
    "ON_ERROR_STOP=1",
    "-t",
    "-A",
    "-c",
    sql,
  ]);

// SHA-256 of a file, streamed (a separate pass after the dump,
// so the dump itself is a plain pipe with no second consumer).
function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const input = createReadStream(path);
    input.on("data", (d) => hash.update(d));
    input.on("error", reject);
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

async function dumpToFile() {
  // The dump streams straight to the file on the host (the
  // backup directory) — no dump bytes cross the operator's
  // connection, and the file is the real backup artifact.
  // The write stream's finish is awaited through finished()
  // (not a late-attached "finish" listener, which can miss
  // the event if the stream already closed).
  const child = spawn("docker", [
    "exec",
    CONTAINER,
    "pg_dump",
    "-U",
    DB_USER,
    "-d",
    DB_NAME,
    "-Fc",
    "-t",
    TABLE,
  ]);
  const out = createWriteStream(DUMP_PATH);
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  child.stdout.pipe(out);
  const [code] = await Promise.all([
    new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    }),
    finished(out),
  ]);
  if (code !== 0) throw new Error(`pg_dump failed (exit ${code}): ${stderr.trim()}`);
  const size = statSync(DUMP_PATH).size;
  if (size === 0) throw new Error("pg_dump wrote an empty file");
  return { size, checksum: await sha256File(DUMP_PATH) };
}

async function restoreFromFile(noTablespaces) {
  // pg_restore reads the custom-format archive from stdin.
  const args = ["pg_restore", "-U", DB_USER, "-d", SCRATCH_DB];
  if (noTablespaces) args.push("--no-tablespaces");
  const child = dockerIn(args);
  let err = "";
  child.stderr.on("data", (d) => {
    err += d;
  });
  const input = createReadStream(DUMP_PATH);
  input.pipe(child.stdin);
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (err.trim()) log(`pg_restore stderr: ${err.trim().split("\n").slice(0, 5).join(" | ")}`);
  if (code !== 0) throw new Error(`pg_restore failed (exit ${code})`);
}

async function createScratch() {
  await docker([
    "psql",
    "-U",
    DB_USER,
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    `CREATE DATABASE ${SCRATCH_DB};`,
  ]);
  await psql(SCRATCH_DB, "CREATE EXTENSION postgis;");
}

async function dropScratch() {
  await docker([
    "psql",
    "-U",
    DB_USER,
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    `DROP DATABASE IF EXISTS ${SCRATCH_DB};`,
  ]).catch((e) => log(`scratch drop failed (ignored): ${e.message}`));
}

async function main() {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const liveCount = Number(await psql(DB_NAME, `SELECT count(*) FROM ${TABLE};`));
  if (!Number.isInteger(liveCount)) throw new Error(`live count is not a number: ${liveCount}`);
  log(`live ${TABLE}: ${liveCount.toLocaleString("en-GB")} rows`);

  try {
    await createScratch();
    log(`scratch database ${SCRATCH_DB} created (PostGIS enabled)`);
    const { size, checksum } = await dumpToFile();
    log(`dump written: ${DUMP_PATH} (${size.toLocaleString("en-GB")} bytes, sha256 ${checksum})`);
    try {
      await restoreFromFile(false);
    } catch (e) {
      // The dump may name the live_space tablespace. It exists
      // cluster-wide, so a faithful restore should work — but
      // if it does not, retry from a clean scratch database
      // without the tablespace clause instead of failing.
      log(`restore with tablespace failed (${e.message}); retrying with --no-tablespaces`);
      await dropScratch();
      await createScratch();
      await restoreFromFile(true);
    }
    const scratchCount = Number(await psql(SCRATCH_DB, `SELECT count(*) FROM ${TABLE};`));
    log(`scratch ${TABLE}: ${scratchCount.toLocaleString("en-GB")} rows`);
    if (scratchCount !== liveCount) {
      throw new Error(`COUNT MISMATCH: live ${liveCount}, scratch ${scratchCount}`);
    }
    log(
      `REHEARSAL PASSED: restored ${TABLE} matches live (${liveCount.toLocaleString("en-GB")} rows)`,
    );
  } finally {
    await dropScratch();
    rmSync(DUMP_PATH, { force: true });
    log("cleanup done (scratch database dropped, dump file deleted)");
  }
}

main().catch((e) => {
  console.error(`[rehearsal] FAILED: ${e.message}`);
  process.exit(1);
});
