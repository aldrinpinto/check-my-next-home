// Step 6 backup copy (3 Dec 2026): after each successful flood swap,
// the loader writes a fresh compressed copy (pg_dump, custom format
// -Fc) of the live table to the MAIN disk, in a dedicated folder.
//
// DISABLED (BUG-422, 7 Dec 2026): the flood loaders currently pass
// backup.enabled false, so no copy runs after a swap. The runner
// stays in place for a manual re-run.
//
// WHY: the OVH automatic backup covers the main/system disk only.
// The flood tables moved to the 200 GB additional disk (Steps 2–5),
// so they left that cover. This copy puts them back under it: a
// compressed dump on the main disk, refreshed after every flood
// swap, so the automatic backup carries a recent copy of each
// flood table. One copy per table is kept.
//
// THE ORDER (mandatory, never reversed): write the new copy to a
// TEMP file -> verify it (non-zero size, SHA-256 recorded, and
// pg_restore -l lists the table — the archive must prove
// readable) -> delete the OLD copy -> rename the new one into
// place. The old copy is never deleted before the new one is
// verified: a failed dump or a failed verification leaves the
// old copy untouched and the temp file is deleted.
//
// THE SPACE CHECK: the main disk is the tight one (31 GB free
// when this was built). Before writing, the free space is
// measured and the copy is skipped LOUDLY — a clear log line,
// not a failure, no retry — when writing it would leave less
// than 5 GiB free afterwards. The peak while writing is the old
// copy plus the new one, so the check sizes on that: the free
// figure already counts the old copy as used, so the check is
// free - estimated new size >= 5 GiB. The estimate is the old
// copy's size x 1.1 when one exists (the new copy is the same
// data, a little grown), else the live table's size x 0.6 (a
// conservative compression guess — the real copy is smaller).
//
// BACKGROUND: the copy never blocks the loader run — the live
// data is already swapped by then. The loader spawns the runner
// (loaders/flood-backup-run.mjs) detached + unref'd; the runner
// logs to the backup log file. A copy failure is logged loudly
// and never fails the loader run.
//
// THE DUMP: pg_dump runs inside the database container
// (docker exec cmnh-db pg_dump -Fc -t <table>), streaming to
// the temp file on the host. It needs no password: the postgres
// image trusts local connections, and docker exec connects over
// the local socket (verified on the play server 3 Dec 2026).
// Verification streams the temp file back into the container's
// pg_restore -l over stdin (docker exec -i), which lists the
// archive's table entries — proving the archive is readable.
// The table name is always one of BACKUP_TABLES (an allowlist),
// never user input, so it is safe in the command.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { freeBytesOn } from "./disk-gate.mjs";

// Only these tables get a backup copy: the two flood tables that
// live on the additional disk. flood_defences stays on the main
// disk and is already covered by the OVH automatic backup.
export const BACKUP_TABLES = ["flood_layers", "flood_climate_layers"];
export const BACKUP_DIR_DEFAULT = "/home/ubuntu/cmnh-backups";
export const BACKUP_MARGIN_BYTES = 5 * 1024 ** 3;
export const BACKUP_GROWTH_FACTOR = 1.1;
export const BACKUP_COMPRESS_ESTIMATE = 0.6;
export const BACKUP_CONTAINER = "cmnh-db";
export const BACKUP_DB_USER = "cmnh";
export const BACKUP_DB_NAME = "check_my_next_home";

export function isBackupTable(table) {
  return BACKUP_TABLES.includes(table);
}

export function backupFilePath(dir, table) {
  return join(dir, `${table}.dump`);
}

export function backupTempPrefix(dir, table) {
  return join(dir, `${table}.dump.tmp-`);
}

export function backupTempPath(dir, table) {
  return `${backupTempPrefix(dir, table)}${Date.now()}-${process.pid}`;
}

export function backupLogPath(dir, table) {
  return join(dir, `${table}.backup.log`);
}

// The new copy's size, estimated before writing. When a copy
// already exists the new one is the same data a little grown;
// otherwise the live table's size times a conservative
// compression guess.
export function estimateCopyBytes({ liveBytes, oldCopyBytes }) {
  if (oldCopyBytes != null) return Math.ceil(oldCopyBytes * BACKUP_GROWTH_FACTOR);
  return Math.ceil(liveBytes * BACKUP_COMPRESS_ESTIMATE);
}

// The space verdict: free - estimated new size must leave the
// margin. The free figure already counts the old copy as used,
// so the old+new peak is covered by this one check.
export function checkBackupSpace({ freeBytes, estimateBytes, marginBytes = BACKUP_MARGIN_BYTES }) {
  const remainingBytes = freeBytes - estimateBytes;
  if (remainingBytes >= marginBytes) return { ok: true, remainingBytes, reason: null };
  return {
    ok: false,
    remainingBytes,
    reason:
      `would leave ${formatBytes(remainingBytes)} free (< ${formatBytes(marginBytes)} margin) ` +
      `after a ~${formatBytes(estimateBytes)} copy`,
  };
}

export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

// The live table's on-disk size, read from the database
// (pg_total_relation_size: table + TOAST + indexes — the same
// figure the disk gate measures from).
export async function measureLiveBytes(query, table) {
  const { rows } = await query("SELECT pg_total_relation_size($1::regclass)::bigint AS bytes", [
    table,
  ]);
  return Number(rows[0]?.bytes ?? 0);
}

// The live table's size via the container's psql (the runner's
// path — it has no pg client, and psql over the local socket
// needs no password, like pg_dump).
export function dockerMeasureLiveBytes(table) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      [
        "exec",
        BACKUP_CONTAINER,
        "psql",
        "-U",
        BACKUP_DB_USER,
        "-d",
        BACKUP_DB_NAME,
        "-t",
        "-A",
        "-c",
        `SELECT pg_total_relation_size('${table}')`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`psql exited ${code}: ${stderr.trim().split(/\r?\n/)[0] ?? ""}`));
        return;
      }
      resolve(Number(stdout.trim()));
    });
  });
}

function dumpCommand(table) {
  return {
    cmd: "docker",
    args: [
      "exec",
      BACKUP_CONTAINER,
      "pg_dump",
      "-U",
      BACKUP_DB_USER,
      "-d",
      BACKUP_DB_NAME,
      "-Fc",
      "-t",
      table,
    ],
  };
}

function restoreListCommand() {
  return { cmd: "docker", args: ["exec", "-i", BACKUP_CONTAINER, "pg_restore", "-l"] };
}

// Run a child process, collecting stdout/stderr, and resolve
// with its exit code. The caller owns stdin (a dump streams
// out; a restore-list streams the archive in).
function runChild(spawnFn, { cmd, args }, { stdinStream = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdinStream) stdinStream.pipe(child.stdin);
    else child.stdin.end();
  });
}

// The SHA-256 of a file, streamed (the copy is gigabytes —
// never read whole into memory). Recorded in the log with the
// copy, so a later integrity check has something to compare.
export async function sha256File(path) {
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

function cleanStaleTemps(fs, dir, table) {
  try {
    const prefix = `${table}.dump.tmp-`;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(prefix)) fs.rmSync(join(dir, name), { force: true });
    }
  } catch {
    // Best effort only — a stale temp is harmless; the new
    // run uses a fresh unique name.
  }
}

/**
 * The full copy sequence for one table. Never throws: every
 * failure is logged and returned as { status: "failed" }, and
 * the old copy is untouched unless the new one verified.
 *
 * @param {{ table: string, dir?: string, spawnFn?: any, fs?: any, measureLive?: (table: string) => Promise<number>, freeBytes?: (dir: string) => number, log?: (line: string) => void }} options
 */
export async function runBackupCopy({
  table,
  dir = BACKUP_DIR_DEFAULT,
  spawnFn = spawn,
  fs: fsDeps = null,
  measureLive = dockerMeasureLiveBytes,
  freeBytes = freeBytesOn,
  log = () => {},
} = {}) {
  const fs = fsDeps ?? {
    existsSync,
    mkdirSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    createReadStream,
    createWriteStream,
  };
  const tag = `backup copy · ${table}`;
  if (!isBackupTable(table)) {
    log(`${tag} · skipped — ${table} is not a backup table`);
    return { status: "skipped", table, reason: "not a backup table" };
  }
  const finalPath = backupFilePath(dir, table);
  let tempPath = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    cleanStaleTemps(fs, dir, table);
    const oldCopyBytes = fs.existsSync(finalPath) ? fs.statSync(finalPath).size : null;
    let liveBytes;
    try {
      liveBytes = await measureLive(table);
    } catch (error) {
      const reason = `could not measure the live table size — ${String(error?.message ?? error).split(/\r?\n/)[0]}`;
      log(`${tag} · skipped — ${reason}`);
      return { status: "skipped", table, reason };
    }
    const estimateBytes = estimateCopyBytes({ liveBytes, oldCopyBytes });
    const free = freeBytes(dir);
    const check = checkBackupSpace({ freeBytes: free, estimateBytes });
    if (!check.ok) {
      log(`${tag} · skipped — ${check.reason} · ${formatBytes(free)} free on the main disk`);
      return { status: "skipped", table, reason: check.reason };
    }
    log(
      `${tag} · starting · live ${formatBytes(liveBytes)}` +
        (oldCopyBytes != null ? ` · old copy ${formatBytes(oldCopyBytes)}` : " · no old copy") +
        ` · est. new copy ~${formatBytes(estimateBytes)} · ${formatBytes(free)} free`,
    );

    // 1. Dump to a temp file (streamed — never buffered).
    tempPath = backupTempPath(dir, table);
    const { cmd, args } = dumpCommand(table);
    const out = fs.createWriteStream(tempPath);
    const dump = spawnFn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let dumpStderr = "";
    dump.stdout.pipe(out);
    dump.stderr.on("data", (chunk) => {
      dumpStderr += chunk;
    });
    const dumpCode = await new Promise((resolve, reject) => {
      dump.on("error", reject);
      dump.on("close", resolve);
    });
    await finished(out);
    if (dumpCode !== 0) {
      const reason = `pg_dump exited ${dumpCode}: ${dumpStderr.trim().split(/\r?\n/)[0] ?? ""}`;
      log(`${tag} · FAILED — ${reason} · old copy kept`);
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
      return { status: "failed", table, reason };
    }

    // 2. Verify: non-zero size, SHA-256 recorded, and
    // pg_restore -l lists the table's data — the archive
    // must prove readable before the old copy is touched.
    const size = fs.statSync(tempPath).size;
    if (size === 0) {
      log(`${tag} · FAILED — pg_dump wrote an empty file · old copy kept`);
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
      return { status: "failed", table, reason: "empty dump file" };
    }
    const checksum = await sha256File(tempPath);
    const list = restoreListCommand();
    // The archive stream opens asynchronously, and the child
    // can close before the open lands (the test fake closes on
    // the next tick; a real pg_restore can too). If the temp
    // file is renamed or deleted before the open, it fails
    // with an uncaught ENOENT — the load-flood-backup flake
    // (BUG-425). Wait for the open first: once the fd is held,
    // rename and unlink cannot break the stream.
    const verifyStream = fs.createReadStream(tempPath);
    await once(verifyStream, "open");
    const listed = await runChild(spawnFn, list, { stdinStream: verifyStream });
    const hasTableData = listed.stdout.includes(`TABLE DATA public ${table} `);
    const hasTable = listed.stdout.includes(`TABLE public ${table} `);
    if (listed.code !== 0 || !hasTableData || !hasTable) {
      const reason =
        listed.code !== 0
          ? `pg_restore -l exited ${listed.code}: ${listed.stderr.trim().split(/\r?\n/)[0] ?? ""}`
          : `pg_restore -l does not list ${table} — archive unreadable`;
      log(`${tag} · FAILED — ${reason} · old copy kept`);
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
      return { status: "failed", table, reason };
    }
    log(
      `${tag} · dumped ${formatBytes(size)} · sha256 ${checksum} · verified (TABLE DATA present)`,
    );

    // 3. Rotate — only now the old copy goes: delete it, then
    // rename the verified new copy into place. If the process
    // dies between the two, the temp file is still there and
    // the copy is recovered by renaming it.
    if (fs.existsSync(finalPath)) fs.rmSync(finalPath);
    fs.renameSync(tempPath, finalPath);
    tempPath = null;
    log(`${tag} · done · ${finalPath} (${formatBytes(size)}) · sha256 ${checksum}`);
    return { status: "done", table, bytes: size, checksum, path: finalPath };
  } catch (error) {
    const reason = String(error?.message ?? error).split(/\r?\n/)[0];
    log(`${tag} · FAILED — ${reason} · old copy kept`);
    if (tempPath) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
    }
    return { status: "failed", table, reason };
  }
}

/**
 * The loader-side fire-and-forget: spawn the runner detached +
 * unref'd, so the copy runs after the loader exits and never
 * blocks the run. Never throws — a spawn failure is logged and
 * the run is unaffected. The runner's own log file carries the
 * copy's progress; this only records that it started.
 * @param {object} opts
 * @param {string} opts.table
 * @param {string} [opts.dir]
 * @param {object} [opts.progress]
 * @param {(args: { table: string, dir: string }) => { spawned: boolean, pid?: number, reason?: string }} [opts.spawnFn]
 * @param {boolean} [opts.enabled]
 * @returns {{ spawned: boolean, pid?: number, reason?: string }}
 */
export function spawnBackupCopy({
  table,
  dir = BACKUP_DIR_DEFAULT,
  progress = null,
  spawnFn = null,
  enabled = false,
} = {}) {
  if (!enabled) return { spawned: false, reason: "backup copy not enabled" };
  if (!isBackupTable(table)) return { spawned: false, reason: `${table} is not a backup table` };
  if (spawnFn) {
    try {
      return spawnFn({ table, dir });
    } catch (error) {
      progress?.stage(
        `backup copy failed to start · ${table} · ${String(error?.message ?? error).split(/\r?\n/)[0]}`,
      );
      return { spawned: false, reason: String(error?.message ?? error) };
    }
  }
  try {
    const runnerPath = fileURLToPath(new URL("./flood-backup-run.mjs", import.meta.url));
    const child = spawn(process.execPath, [runnerPath, "--table", table, "--dir", dir], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    progress?.stage(`backup copy started (background) · ${table} → ${dir}`);
    return { spawned: true, pid: child.pid };
  } catch (error) {
    progress?.stage(
      `backup copy failed to start · ${table} · ${String(error?.message ?? error).split(/\r?\n/)[0]}`,
    );
    return { spawned: false, reason: String(error?.message ?? error) };
  }
}
