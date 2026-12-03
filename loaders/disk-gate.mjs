// The pre-filing disk gate (BUG-412).
//
// THE DEFECT (BUG-412, 3 Dec 2026): the surface-water load filed
// 405,438 shapes into flood_layers without anyone projecting the
// main-disk cost first. The staging wall had been flagged and fixed
// (BUG-405: a 50 GB additional disk for staging), but the live
// wall was not: the copy into the live table (~19 GB), the retained
// WAL of the one 3.5-hour swap transaction (~3 GB observed), and
// the cleanup DELETE's WAL (~19 GB) were never measured against
// the 23 GB free — and all three were computable from the staged
// data before filing. Postgres PANIC'd twice on ENOSPC (BUG-410,
// BUG-411). This module is the prevention: measure what filing
// will cost, measure what the disk has, and refuse to file when
// the two do not fit — loudly, before anything live changes.
//
// THE PROJECTION. Staged bytes come from pg_total_relation_size
// of the stage table (the honest on-disk figure — geometries live
// in TOAST, so pg_column_size would under-read them), scaled by
// the layer's share of the staged rows for shared stage tables.
// The live table grows by ~the staged bytes (new rows are
// appended; the old rows become dead space the table file does
// not give back until VACUUM). The swap's retained WAL is two
// 1.0x factors (option-4 lab: one DELETE and one INSERT each
// log ~1.0x the data volume) — DISK_GATE_WAL_FACTOR = 2 for a
// DELETE+INSERT swap; a loader whose swap is INSERT-only passes
// walFactor 1. A safety margin sits on top (below).
//
// THE MARGIN. DISK_GATE_SAFETY_MARGIN_BYTES = 5 GB: filing must
// leave 5 GB free AFTER the projected cost. That is ~5x
// max_wal_size (1 GB) of breathing room for the database's own
// WAL, checkpoints and autovacuum plus the app's own writes
// while a filing runs. It sits below the heartbeat's 15 GB
// warning level (progress.mjs DISK_FREE_WARN_GB): the warning
// says "getting tight"; the gate is the hard floor — never file
// unless 5 GB remains afterwards.
//
// THE FILESYSTEMS — two of them, measured separately
// (follow-up fix, 3 Dec 2026). The first version of this
// gate measured one filesystem — the Docker data-root —
// and that was true THEN: live tables and pg_wal both sat
// on the main disk, so one free figure covered live growth
// and WAL together. The 200 GB additional-disk move (decided
// 3 Dec 2026) breaks that claim: the flood live tables move
// into a `live_space` tablespace on the new disk
// (/mnt/additional-disk) and pg_wal becomes a symlink to
// the new disk. A gate that still measured only the main
// disk (~36 GB free) would WRONGLY REFUSE a layer-4 filing
// (needs ~62 GB with the 2.0x WAL factor + 5 GiB margin)
// that fits on the new disk (~99 GB free) — and could
// wrongly PASS a filing the new disk cannot take if the
// main disk were roomier. So the gate now resolves, and
// measures, both:
//
//   LIVE — the target live table's tablespace, read from
//   the database (pg_tablespace_location for the table's
//   tablespace; the loader threads the live table name
//   through the gate call sites). A table in pg_default
//   resolves to the data directory below; a table in a
//   real tablespace resolves to that tablespace's location
//   — a host path the loader CAN stat, because the disk is
//   bind-mounted into the container at the same path
//   (/mnt/additional-disk). The live growth (staged bytes
//   + margin) must fit on THIS disk.
//   WAL — PGWAL_HOST_PATH (explicit operator override)
//   first; else the pg_wal symlink under the data
//   directory, followed to its target; else the data
//   directory itself (WAL inside pgdata, today's layout).
//   The WAL (walFactor x staged bytes + margin) must fit
//   on THIS disk. OPERATOR STEP: when pg_wal moves to the
//   new disk, set PGWAL_HOST_PATH=/mnt/additional-disk/pg_wal
//   (in server.env.local, which the loaders source) — the
//   symlink lives inside the container's pgdata, which
//   the host loader cannot see, so without the override
//   the gate would measure the main disk for WAL and
//   wrongly refuse. The resolved directories and their
//   free bytes are logged on every gate run, so a layout
//   change is visible in the log.
//
//   SAME FILESYSTEM — when both resolve to one filesystem
//   (detected by path, then by device number — string
//   equality alone cannot tell, since the live tablespace
//   and pg_wal are different directories on the same
//   disk), the old combined check applies: live + WAL +
//   one margin against the one free figure. When they
//   differ, each side must fit on its own disk.
//
//   DATA DIRECTORY (verified against the play server 3 Dec
//   2026, not guessed). The loaders run host-side; the
//   database lives in the named Docker volume
//   check-my-next-home_cmnh-pgdata, whose host path
//   /var/lib/docker/volumes/.../_data the ubuntu user
//   CANNOT stat (EACCES — verified live). What the loader
//   CAN stat: the Docker data-root (/var/lib/docker, from
//   `docker info`), which holds every named volume on the
//   same filesystem as the pgdata volume (no separate mount
//   below it — verified via mount), and the loader's own
//   checkout directory (same filesystem, /dev/sda1).
//   Resolution order: PGDATA_HOST_PATH (explicit operator
//   override, for the day the database moves) → Docker
//   data-root → process.cwd().
//
// THE REFUSAL (distinct from a load failure, by design). A gate
// refusal is NOT a failed load: staging and the checkpoint are
// left intact, no live table is touched, and the run must NOT
// be counted toward the auto-resume rule's 10-consecutive-
// failure guard (a full disk would otherwise burn the retry
// budget on refusals that can never succeed until someone frees
// disk). So a refusal carries its own log line — "disk gate
// refused · ..." via progress.stage, never progress.failed —
// its own error (DiskGateRefusal, code DISK_GATE_REFUSED, and
// deliberately no "fail" in any refusal text, so a watch
// grepping for FAILED/failed lines cannot mistake it for one),
// and its own exit code (DISK_GATE_REFUSAL_EXIT_CODE = 3).
// Loaders check isDiskGateRefusal in their filing catches and
// rethrow without the failed line; their top-level catch prints
// a "disk gate refused" line (not "FAILED") and exits 3. The
// progress watch treats a refusal as "waiting for headroom",
// not as a failure to resume.
//
// THE CLEAR (also BUG-412, option-4 Change 1). The post-swap
// cleanup used to DELETE the staged rows — ~1.0x the staged
// data in WAL, which is what killed Postgres twice. clearStaging
// now TRUNCATEs (WAL ~0, measured in the option-4 lab) when the
// stage table holds only this layer's rows, and falls back to a
// batched DELETE — 10,000 rows per statement, each its own
// implicit transaction so the WAL recycles between batches —
// when another layer's rows share the table. TRUNCATE stays
// inside clear()'s existing transaction with the checkpoint
// delete; the batched fallback runs first (outside any
// transaction), then the checkpoint delete on its own. A
// failure in either path still leaves both for the next run.

import { execFileSync } from "node:child_process";
import { readlinkSync, realpathSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatCount } from "./progress.mjs";

// Filing must leave this much free AFTER the projected cost
// (live growth + WAL). ~5x max_wal_size (1 GB): room for the
// database's own WAL, checkpoints and autovacuum plus the
// app's writes while a filing runs.
export const DISK_GATE_SAFETY_MARGIN_BYTES = 5 * 1024 ** 3;

// Retained WAL per mutating statement in the swap, as a
// multiple of the staged data volume (option-4 lab: one
// DELETE and one INSERT each log ~1.0x). The flood swap does
// both, so its factor is 2; an INSERT-only swap passes 1.
export const DISK_GATE_WAL_FACTOR_PER_STATEMENT = 1;
export const DISK_GATE_WAL_FACTOR = 2 * DISK_GATE_WAL_FACTOR_PER_STATEMENT;

// Rows per statement in the batched-DELETE fallback: ~500 MB
// of WAL per batch at surface-water row sizes, recycled
// between batches.
export const DISK_GATE_CLEAR_BATCH_ROWS = 10_000;

// A gate refusal is not a load failure: its own exit code,
// so the runner and the progress watch can tell it apart
// from exit 1 (failed).
export const DISK_GATE_REFUSAL_EXIT_CODE = 3;

export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export class DiskGateRefusal extends Error {
  constructor(message, details) {
    super(message);
    this.name = "DiskGateRefusal";
    this.code = "DISK_GATE_REFUSED";
    this.details = details;
  }
}

export function isDiskGateRefusal(error) {
  return !!error && (error.name === "DiskGateRefusal" || error.code === "DISK_GATE_REFUSED");
}

// The pure decision: required = live growth + WAL + margin.
// Live growth is the staged bytes (new rows appended; the old
// rows' space is not given back until VACUUM). WAL is
// walFactor x staged bytes. Free must cover all three.
export function evaluateDiskGate({
  stagedBytes,
  freeBytes,
  walFactor = DISK_GATE_WAL_FACTOR,
  marginBytes = DISK_GATE_SAFETY_MARGIN_BYTES,
}) {
  const liveGrowthBytes = stagedBytes;
  const walBytes = Math.ceil(stagedBytes * walFactor);
  const requiredBytes = liveGrowthBytes + walBytes + marginBytes;
  return {
    ok: freeBytes >= requiredBytes,
    stagedBytes,
    liveGrowthBytes,
    walBytes,
    requiredBytes,
    freeBytes,
    marginBytes,
    shortfallBytes: Math.max(0, requiredBytes - freeBytes),
  };
}

// The two-disk decision (follow-up fix, 3 Dec 2026): the live
// table's disk and the WAL disk are different filesystems, so
// each side is judged against its own free figure. The margin
// sits on BOTH sides — each disk must still have breathing
// room after its own cost lands. This is used only when the
// two disks differ; when they are one filesystem the combined
// check above applies instead (a per-side check there would
// wrongly pass a filing whose two costs together exceed the
// one free figure).
export function evaluateDiskGateTwo({
  stagedBytes,
  liveFreeBytes,
  walFreeBytes,
  walFactor = DISK_GATE_WAL_FACTOR,
  marginBytes = DISK_GATE_SAFETY_MARGIN_BYTES,
}) {
  const liveGrowthBytes = stagedBytes;
  const walBytes = Math.ceil(stagedBytes * walFactor);
  const liveRequiredBytes = liveGrowthBytes + marginBytes;
  const walRequiredBytes = walBytes + marginBytes;
  const liveOk = liveFreeBytes >= liveRequiredBytes;
  const walOk = walFreeBytes >= walRequiredBytes;
  return {
    ok: liveOk && walOk,
    stagedBytes,
    liveGrowthBytes,
    walBytes,
    liveRequiredBytes,
    walRequiredBytes,
    liveFreeBytes,
    walFreeBytes,
    marginBytes,
    liveOk,
    walOk,
    liveShortfallBytes: Math.max(0, liveRequiredBytes - liveFreeBytes),
    walShortfallBytes: Math.max(0, walRequiredBytes - walFreeBytes),
    shortfallBytes:
      Math.max(0, liveRequiredBytes - liveFreeBytes) + Math.max(0, walRequiredBytes - walFreeBytes),
  };
}

// The staged data's on-disk size, in bytes. pg_total_relation_size
// is the table + TOAST + indexes — the figure the live copy will
// roughly reproduce. For a shared stage table the layer's share
// is its row fraction (rows in one table are similar-sized).
export async function measureStagedBytes(
  client,
  stageTable,
  { layerColumn = null, layerValue = null } = {},
) {
  const { rows: sizeRows } = await client.query(
    "SELECT pg_total_relation_size($1::regclass)::bigint AS bytes",
    [stageTable],
  );
  const relationBytes = Number(sizeRows[0]?.bytes ?? 0);
  const { rows: totalRows } = await client.query(`SELECT count(*)::int AS n FROM ${stageTable}`);
  const total = totalRows[0]?.n ?? 0;
  let layerRows = total;
  if (layerColumn) {
    const { rows: layerRowsRes } = await client.query(
      `SELECT count(*)::int AS n FROM ${stageTable} WHERE ${layerColumn} = $1`,
      [layerValue],
    );
    layerRows = layerRowsRes[0]?.n ?? 0;
  }
  const stagedBytes = total === 0 ? 0 : Math.round((relationBytes * layerRows) / total);
  return { relationBytes, totalRows: total, layerRows, stagedBytes };
}

function defaultDockerRoot() {
  try {
    const out = execFileSync("docker", ["info", "--format", "{{.DockerRootDir}}"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const root = String(out).trim();
    return root || null;
  } catch {
    return null;
  }
}

// Where to measure free space: the filesystem holding the
// database's data. PGDATA_HOST_PATH wins when set (the day the
// database moves, the operator names its new home); then the
// Docker data-root, which holds every named volume; then the
// loader's own checkout directory, on the same filesystem as
// the data volume in the current layout. The volume's own host
// path is deliberately NOT used: the loader user cannot stat
// it (EACCES, verified on the play server).
export function resolveDataDir({ env = process.env, dockerRoot = defaultDockerRoot } = {}) {
  if (env.PGDATA_HOST_PATH) return { dir: env.PGDATA_HOST_PATH, source: "PGDATA_HOST_PATH" };
  const root = dockerRoot();
  if (root) return { dir: root, source: "docker-root" };
  return { dir: process.cwd(), source: "cwd" };
}

export function freeBytesOn(dir) {
  const stats = statfsSync(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

// The live table's tablespace, read from the database. The
// LEFT JOIN keeps the default tablespace visible: reltablespace
// is 0 there, so spcname and location come back NULL instead
// of the row vanishing (pg_tablespace_location is never called
// with 0). A missing table is a loud error — measuring the
// wrong disk silently is the BUG-412 defect, so the gate
// fails the run rather than guessing.
export async function resolveLiveTablespace(client, liveTable) {
  const { rows } = await client.query(
    `SELECT t.spcname AS tablespace, pg_tablespace_location(t.oid) AS location
       FROM pg_class c LEFT JOIN pg_tablespace t ON t.oid = c.reltablespace
      WHERE c.relname = $1`,
    [liveTable],
  );
  if (rows.length === 0)
    throw new Error(`disk gate: live table ${liveTable} not found — cannot resolve its tablespace`);
  return {
    tablespace: rows[0]?.tablespace ?? "pg_default",
    location: rows[0]?.location ?? null,
  };
}

// Where the live growth lands: the target live table's
// tablespace disk. A table in a real tablespace resolves to
// that tablespace's location — a host path the loader can
// stat, because the disk is bind-mounted into the container
// at the same path. A table in pg_default (or no live table
// named — every non-flood loader, whose live tables never
// leave the main disk) resolves to the data directory, as
// the first version of the gate did.
export async function resolveLiveDir(
  client,
  { liveTable = null, resolveDir = resolveDataDir } = {},
) {
  if (!liveTable) return resolveDir();
  const { tablespace, location } = await resolveLiveTablespace(client, liveTable);
  if (!location) return { ...resolveDir(), tablespace, liveTable };
  return { dir: location, source: `tablespace ${tablespace}`, tablespace, liveTable };
}

// Where the WAL lands. PGWAL_HOST_PATH wins when set — the
// operator names the WAL's host path (required once pg_wal
// moves: the symlink lives inside the container's pgdata,
// which the host loader cannot see). Else the pg_wal symlink
// under the data directory is followed to its target (the
// post-move layout, when the data directory is a real pgdata
// path). Else WAL lives inside pgdata on the data directory's
// own filesystem — today's layout, where pg_wal is a real
// directory, not a symlink.
export function resolveWalDir({ env = process.env, dataDir = null } = {}) {
  if (env.PGWAL_HOST_PATH) return { dir: env.PGWAL_HOST_PATH, source: "PGWAL_HOST_PATH" };
  const base = dataDir ?? resolveDataDir({ env }).dir;
  try {
    const link = readlinkSync(join(base, "pg_wal"));
    const target = link.startsWith("/") ? link : join(base, link);
    return { dir: target, source: "pg_wal symlink" };
  } catch {
    return { dir: base, source: "pgdata" };
  }
}

// Do two directories sit on one filesystem? Same string is
// the same path; otherwise resolve symlinks and compare the
// device numbers — two different directories on one disk
// (a tablespace and pg_wal on the new disk) share a device.
// An unresolvable path answers false, so a missing directory
// never masquerades as the same disk as another.
export function sameFilesystem(dirA, dirB) {
  if (!dirA || !dirB) return false;
  if (dirA === dirB) return true;
  try {
    if (realpathSync(dirA) === realpathSync(dirB)) return true;
  } catch {
    // Fall through to the device comparison.
  }
  try {
    return statSync(dirA).dev === statSync(dirB).dev;
  } catch {
    return false;
  }
}

// Does the stage table hold rows for another layer (or, for a
// filtered stage, another value)? Whole-table stages belong to
// one loader, so there is nothing else to protect.
export async function stagingHasOtherLayers(
  client,
  stageTable,
  { layerColumn = null, layerValue = null } = {},
) {
  if (!layerColumn) return false;
  const { rows } = await client.query(
    `SELECT count(*)::int AS n FROM ${stageTable} WHERE ${layerColumn} <> $1`,
    [layerValue],
  );
  return (rows[0]?.n ?? 0) > 0;
}

// Delete this layer's staged rows in committed batches. CALL
// ONLY outside an explicit transaction: each DELETE is its own
// implicit transaction, so the WAL recycles between batches
// instead of accumulating to the whole layer (the BUG-410/411
// shape). Returns the rows deleted.
export async function clearStagingBatched(
  client,
  stageTable,
  { layerColumn = null, layerValue = null, batchRows = DISK_GATE_CLEAR_BATCH_ROWS } = {},
) {
  let deleted = 0;
  for (;;) {
    const res = layerColumn
      ? await client.query(
          `DELETE FROM ${stageTable} WHERE ${layerColumn} = $1 AND ctid IN (SELECT ctid FROM ${stageTable} WHERE ${layerColumn} = $1 LIMIT $2)`,
          [layerValue, batchRows],
        )
      : await client.query(
          `DELETE FROM ${stageTable} WHERE ctid IN (SELECT ctid FROM ${stageTable} LIMIT $1)`,
          [batchRows],
        );
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n === 0) return deleted;
  }
}

// The gate itself: measure the staged bytes, measure the free
// bytes on the filesystems a filing touches, decide, and log
// the numbers either way. On a pass it returns the verdict; on
// a refusal it logs the refusal line and throws DiskGateRefusal
// — staging and checkpoint intact, no live table touched.
// stagedBytes / freeBytes overrides exist for tests (the
// production call passes neither); freeBytes keeps the
// original single-disk behaviour, while liveFreeBytes /
// walFreeBytes (+ liveDir / walDir) pin the two-disk path.
export async function checkDiskGate(
  client,
  {
    stageTable,
    layerColumn = null,
    layerValue = null,
    walFactor = DISK_GATE_WAL_FACTOR,
    marginBytes = DISK_GATE_SAFETY_MARGIN_BYTES,
    progress = null,
    loaderName = "loader",
    liveTable = null,
    stagedBytes: stagedBytesOverride = null,
    freeBytes: freeBytesOverride = null,
    liveFreeBytes: liveFreeBytesOverride = null,
    walFreeBytes: walFreeBytesOverride = null,
    liveDir: liveDirOverride = null,
    walDir: walDirOverride = null,
    resolveDir = resolveDataDir,
    resolveLiveDir: resolveLiveDirFn = resolveLiveDir,
    resolveWalDir: resolveWalDirFn = resolveWalDir,
  } = {},
) {
  const measured =
    stagedBytesOverride === null
      ? await measureStagedBytes(client, stageTable, { layerColumn, layerValue })
      : {
          relationBytes: stagedBytesOverride,
          totalRows: null,
          layerRows: null,
          stagedBytes: stagedBytesOverride,
        };
  // The shared head of the new-path log lines: what is being
  // filed and what it costs. The tail names the disk(s).
  const costHead = (verdict) =>
    `staged ${formatBytes(measured.stagedBytes)}` +
    (measured.layerRows === null ? "" : ` (${formatCount(measured.layerRows)} rows)`) +
    ` · live +${formatBytes(verdict.liveGrowthBytes)} · WAL ~${formatBytes(verdict.walBytes)}` +
    ` · margin ${formatBytes(marginBytes)}`;
  let decision;
  if (freeBytesOverride !== null) {
    // Legacy single-disk override (the BUG-412 tests): the
    // original behaviour, untouched — one free figure, one
    // combined requirement. Production never passes it.
    const { dir, source } = { dir: null, source: "override" };
    const freeBytes = freeBytesOverride;
    const verdict = evaluateDiskGate({
      stagedBytes: measured.stagedBytes,
      freeBytes,
      walFactor,
      marginBytes,
    });
    const numbers =
      `staged ${formatBytes(measured.stagedBytes)}` +
      (measured.layerRows === null ? "" : ` (${formatCount(measured.layerRows)} rows)`) +
      ` · live +${formatBytes(verdict.liveGrowthBytes)} · WAL ~${formatBytes(verdict.walBytes)}` +
      ` · margin ${formatBytes(marginBytes)} · needs ${formatBytes(verdict.requiredBytes)}` +
      ` · free ${formatBytes(freeBytes)} on ${dir ?? "override"} (${source})`;
    decision = {
      ok: verdict.ok,
      numbers,
      shortText: `short ${formatBytes(verdict.shortfallBytes)}`,
      result: {
        ...verdict,
        ...measured,
        dataDir: dir,
        dataDirSource: source,
        walDir: dir,
        walDirSource: source,
        sameFilesystem: true,
      },
    };
  } else {
    // Tablespace-aware path (follow-up fix, 3 Dec 2026):
    // resolve the live table's disk and the WAL disk, measure
    // each, and judge each side against its own free figure.
    const live = liveDirOverride
      ? { dir: liveDirOverride, source: "override" }
      : await resolveLiveDirFn(client, { liveTable, resolveDir });
    const wal = walDirOverride
      ? { dir: walDirOverride, source: "override" }
      : resolveWalDirFn({ dataDir: resolveDir().dir });
    const liveFree = liveFreeBytesOverride ?? freeBytesOn(live.dir);
    const walFree = walFreeBytesOverride ?? freeBytesOn(wal.dir);
    if (sameFilesystem(live.dir, wal.dir)) {
      // One filesystem: the old combined check — live + WAL
      // + one margin against the one free figure.
      const verdict = evaluateDiskGate({
        stagedBytes: measured.stagedBytes,
        freeBytes: liveFree,
        walFactor,
        marginBytes,
      });
      decision = {
        ok: verdict.ok,
        numbers:
          costHead(verdict) +
          ` · needs ${formatBytes(verdict.requiredBytes)}` +
          ` · free ${formatBytes(liveFree)} on ${live.dir} (${live.source}) · WAL on the same filesystem`,
        shortText: `short ${formatBytes(verdict.shortfallBytes)}`,
        result: {
          ...verdict,
          ...measured,
          dataDir: live.dir,
          dataDirSource: live.source,
          walDir: wal.dir,
          walDirSource: wal.source,
          sameFilesystem: true,
          liveFreeBytes: liveFree,
          walFreeBytes: walFree,
        },
      };
    } else {
      // Two filesystems: each side must fit on its own disk.
      const verdict = evaluateDiskGateTwo({
        stagedBytes: measured.stagedBytes,
        liveFreeBytes: liveFree,
        walFreeBytes: walFree,
        walFactor,
        marginBytes,
      });
      const shorts = [
        verdict.liveOk ? null : `live ${formatBytes(verdict.liveShortfallBytes)}`,
        verdict.walOk ? null : `WAL ${formatBytes(verdict.walShortfallBytes)}`,
      ].filter(Boolean);
      decision = {
        ok: verdict.ok,
        numbers:
          costHead(verdict) +
          ` · needs live ${formatBytes(verdict.liveRequiredBytes)} + WAL ${formatBytes(verdict.walRequiredBytes)}` +
          ` · free live ${formatBytes(liveFree)} on ${live.dir} (${live.source})` +
          ` · free WAL ${formatBytes(walFree)} on ${wal.dir} (${wal.source})`,
        shortText: `short ${shorts.join(" · ")}`,
        result: {
          ...verdict,
          ...measured,
          dataDir: live.dir,
          dataDirSource: live.source,
          walDir: wal.dir,
          walDirSource: wal.source,
          sameFilesystem: false,
        },
      };
    }
  }
  if (decision.ok) {
    progress?.stage(`disk gate passed · ${decision.numbers}`);
    return decision.result;
  }
  const message =
    `disk gate refused · ${decision.numbers} · ${decision.shortText}` +
    ` · staging and checkpoint left intact · resume from the swap`;
  progress?.stage(message);
  throw new DiskGateRefusal(message, decision.result);
}
