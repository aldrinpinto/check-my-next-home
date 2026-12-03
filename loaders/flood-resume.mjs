// Resume support for the flood loaders (BUG-366).
//
// THE DEFECT (BUG-366, 26 Nov 2026): the flood-zones loader died at
// 59% of a 5-hour read when the EA service closed the connection,
// and the run's progress died with it. Staging was a TEMP table
// inside one transaction spanning the whole run, so the 243,750
// features already read were never durable anywhere and the re-run
// had to start from zero. There was no checkpoint to resume from.
//
// THE SHAPE (this module holds it once, for all five flood loaders):
// staging is a PERSISTENT table now (migration 0047), and a
// one-row-per-loader checkpoint records the last fully staged page
// — the resume point — plus the running totals, committed as the
// read proceeds. A killed run's staged rows survive; the next run
// resumes from the checkpoint instead of restarting.
//
// THE INVARIANT that makes this safe (BUG-248 atomicity, unchanged):
// the live tables still change ONLY on a complete, verified swap.
// Staging is never visible to the site. The swap runs in its own
// transaction at the end; a successful swap deletes the staging
// rows and the checkpoint, so nothing is left behind. A failed or
// aborted run leaves staging + checkpoint in place, and the next
// run picks them up.
//
// THE RESUME CONTRACT, enforced by validateCheckpoint:
//   - the checkpoint must belong to the same edition AND the same
//     service count (expected) as the run now starting — a
//     republication between runs invalidates it;
//   - the staged rows must form the read's contiguous prefix:
//     count n with seqs summing to n(n-1)/2 is exactly the set
//     {0..n-1} (seqs are distinct by the UNIQUE constraint), so
//     a gap is caught here, up front, instead of failing at
//     the swap after hours of re-reading. The prefix may run
//     PAST the checkpoint — the interrupted unit's flushed
//     chunks are staged rows too, and the resumed run
//     re-stages them as no-ops — only the checkpointed
//     prefix must be present (staged >= filed_count);
//   - the resume point must sit inside 0..expected.
// Anything else is discarded (staging rows + checkpoint deleted)
// and the run starts from zero, with a log line saying why.
//
// THE IDEMPOTENCY that makes a mid-page kill harmless: every staged
// row carries seq, its ordinal in the read, unique per layer. A
// resumed run re-fetches the page it was interrupted on and
// re-stages it; rows already flushed are ON CONFLICT DO NOTHING
// no-ops, so the staged set is exactly the read's prefix and the
// running totals — seeded from the checkpoint and advanced once
// per page — count every feature once. The checkpoint is written
// only after a whole page (or fixture part, or 1,000 defence
// rows) is staged, so the checkpoint always sits on a unit
// boundary and the interrupted unit is simply re-read.
//
// THE GOLDEN SIFT across a resume: the in-memory sift only ever
// sees the portion read in THIS process. On resume, the staged
// portion's candidates are rebuilt from the staging table
// (stagedGoldenRows): the envelope test mirrors the sift's bbox
// test — an item is retained when its bounding box comes within
// the golden window — so the rebuilt set is exactly what the
// live sift would have retained for that portion, and the
// golden checks run over the whole read either way.
//
// THE LOG (BUG-204, and the founder's 26 Nov refinement: every
// save must be visible): each checkpoint write emits one
// progress line, "checkpoint <read>/<expected> features (<pct>%) ·
// staged <filed> · resume from <next>". One line per committed
// chunk — a page of the live read, a part of a fixture, 1,000
// defence rows — never per row. A resume and a discard each earn
// one stage line; a successful swap earns one staging-cleared
// line. No progress line ever starts with "load-" (the runner
// contract).

import { GOLDEN_WINDOW_MILES } from "./flood-stream.mjs";
import { formatCount } from "./progress.mjs";
import {
  checkDiskGate as runDiskGate,
  clearStagingBatched,
  stagingHasOtherLayers,
} from "./disk-gate.mjs";
import { BACKUP_DIR_DEFAULT, spawnBackupCopy } from "./flood-backup.mjs";
import { ensureStageTable } from "./stage-tables.mjs";

export const FLOOD_RESUME_CHECKPOINT_TABLE = "flood_loader_checkpoint";
export const FLOOD_RESUME_WINDOW_METRES = GOLDEN_WINDOW_MILES * 1609.344;

// BUG-384 (cap, founder-ordered 27 Nov 2026): a transient
// fetch failure retries for at most 30 minutes of wall-clock
// retrying per fetch — long enough to ride out an EA outage
// (BUG-381's ran ~3 minutes), short enough that a dead
// service never parks a run forever. When the budget is
// spent the original error fails the run, and the run waits
// (the founder's rule) instead of retrying. Overridable per
// fetch for tests (retryBudgetMs).
export const TRANSIENT_RETRY_BUDGET_MS = 30 * 60 * 1000;

/**
 * Options for a fetch with the BUG-384/385 transient retry.
 * @typedef {Object} FetchRetryOptions
 * @property {number[]} [delaysMs] - retry delays in ms; the last entry repeats. Pass [] for instant retries in tests.
 * @property {((error: any, attempt: number, delay: number, what: string) => void) | null} [onRetry] - called before each retry (the visible retry line); null by default.
 * @property {number} [retryBudgetMs] - total retry budget in ms; defaults to TRANSIENT_RETRY_BUDGET_MS (30 minutes).
 */

// BUG-384: which fetch failures are worth retrying. A connection
// blip — the service not answering, a reset, a 5xx or a 429 —
// is transient: the read retries it for up to 30 minutes
// (TRANSIENT_RETRY_BUDGET_MS, BUG-384 cap), so a multi-hour
// read never dies on one (BUG-381: the old 5-attempt budget
// ran out after ~3 minutes of connect timeouts) — but a dead
// service still fails the run after half an hour instead of
// parking it forever. Anything else (another 4xx, a contract
// violation,
// a malformed body) fails fast: retrying it cannot help. The
// status, when the loader's fetch stamps it on the error, is
// the authority; the code and message are the backstop for
// errors the transport raises without one.
const TRANSIENT_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
export function isTransientFetchError(error) {
  if (!error || typeof error !== "object") return false;
  const status = error.status;
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
  const code = error.cause?.code ?? error.code;
  if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) return true;
  return /connect timeout|connection (reset|aborted|refused)|socket hang up|timed out|fetch failed|network error|temporarily unavailable/i.test(
    String(error.message ?? ""),
  );
}

// --- checkpoint rows -------------------------------------------------

export async function readCheckpoint(client, loader) {
  const { rows } = await client.query(
    `SELECT loader, layer_type, edition, expected, next_start_index, read_count, filed_count, geoless_count, per_label, updated_at
       FROM ${FLOOD_RESUME_CHECKPOINT_TABLE} WHERE loader = $1`,
    [loader],
  );
  return rows[0] ?? null;
}

export async function writeCheckpoint(client, checkpoint) {
  await client.query(
    `INSERT INTO ${FLOOD_RESUME_CHECKPOINT_TABLE}
       (loader, layer_type, edition, expected, next_start_index, read_count, filed_count, geoless_count, per_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (loader) DO UPDATE SET
       layer_type = EXCLUDED.layer_type,
       edition = EXCLUDED.edition,
       expected = EXCLUDED.expected,
       next_start_index = EXCLUDED.next_start_index,
       read_count = EXCLUDED.read_count,
       filed_count = EXCLUDED.filed_count,
       geoless_count = EXCLUDED.geoless_count,
       per_label = EXCLUDED.per_label,
       updated_at = now()`,
    [
      checkpoint.loader,
      checkpoint.layerType,
      checkpoint.edition,
      checkpoint.expected,
      checkpoint.nextStartIndex,
      checkpoint.read,
      checkpoint.filed,
      checkpoint.geoless,
      JSON.stringify(checkpoint.perLabel),
    ],
  );
}

export async function clearCheckpoint(client, loader) {
  await client.query(`DELETE FROM ${FLOOD_RESUME_CHECKPOINT_TABLE} WHERE loader = $1`, [loader]);
}

// --- staging ---------------------------------------------------------

// The staged shape: the row count and the sum of seqs.
// Together they prove the staged rows are the read's
// contiguous prefix {0..n-1} — seqs are distinct by the
// UNIQUE constraint, and n distinct non-negative integers
// summing to n(n-1)/2 are exactly that set.
export async function stagingCount(client, stageTable, layerType) {
  const { rows } = await client.query(
    `SELECT count(*)::int AS n, coalesce(sum(seq), 0)::bigint AS s FROM ${stageTable} WHERE layer_type = $1`,
    [layerType],
  );
  return { count: rows[0].n, sum: Number(rows[0].s) };
}

// BUG-412: TRUNCATE, not DELETE. A DELETE of the staged rows
// logs ~1.0x the staged data in WAL — the BUG-410/411 crash
// shape (a 405,438-row DELETE against 2.2 GB free). TRUNCATE
// logs ~0 (option-4 lab). But the stage tables are shared —
// flood_stage by zones/rivers-sea/surface-water,
// flood_climate_stage by the two climate loaders — so only
// TRUNCATE when no other layer's rows are present; when they
// are, delete this layer in committed batches instead (each
// batch its own implicit transaction, so the WAL recycles).
// CALL ONLY outside an explicit transaction on the fallback
// path: clear() branches before BEGIN for exactly this reason.
export async function clearStaging(client, stageTable, layerType) {
  const shared = await stagingHasOtherLayers(client, stageTable, {
    layerColumn: "layer_type",
    layerValue: layerType,
  });
  if (!shared) {
    await client.query(`TRUNCATE ${stageTable}`);
    return { method: "truncate", deleted: null };
  }
  const deleted = await clearStagingBatched(client, stageTable, {
    layerColumn: "layer_type",
    layerValue: layerType,
  });
  return { method: "batched-delete", deleted };
}

// --- validation --------------------------------------------------------

// The resume contract, as a pure function (unit-tested): a checkpoint
// is trusted only when it belongs to this edition and this count,
// the staged rows form the read's contiguous prefix reaching at
// least as far as the checkpoint, and the resume point sits
// inside the read.
export function validateCheckpoint({ checkpoint, edition, expected, staged }) {
  if (!checkpoint) return { resumed: false, reason: "no checkpoint" };
  if (checkpoint.edition !== edition)
    return {
      resumed: false,
      reason: `edition changed (${checkpoint.edition} → ${edition})`,
    };
  if (checkpoint.expected !== expected)
    return {
      resumed: false,
      reason: `expected count changed (${checkpoint.expected} → ${expected})`,
    };
  const { count, sum } = staged;
  if (sum !== (count * (count - 1)) / 2)
    return {
      resumed: false,
      reason: `staged ${formatCount(count)} rows with a gap in their seqs — the staged prefix is not contiguous`,
    };
  if (count < checkpoint.filed_count)
    return {
      resumed: false,
      reason: `staged ${formatCount(count)} rows but the checkpoint says ${formatCount(checkpoint.filed_count)}`,
    };
  if (checkpoint.next_start_index < 0 || checkpoint.next_start_index > expected)
    return {
      resumed: false,
      reason: `resume point ${formatCount(checkpoint.next_start_index)} is outside 0–${formatCount(expected)}`,
    };
  return { resumed: true, checkpoint };
}

// --- staged golden candidates ------------------------------------------

// The staged portion's golden candidates, for rebuilding the sift
// after a resume. One query over all the golden homes: a staged row
// is returned when its bounding box (ST_Envelope — the same box the
// in-memory sift tests) comes within the golden window of any home.
// The geometry test would be stricter than the sift's bbox test and
// could drop a candidate the checks need; the envelope test cannot.
// A row near two homes is returned once (one OR per home, one row).
// Only the CHECKPOINTED prefix is returned (seq < filedCount):
// rows flushed past the checkpoint — the interrupted unit's
// staged chunks — are re-read and re-offered by the resumed run,
// so returning them here would duplicate them in the sift and
// inflate the golden counts.
export async function stagedGoldenRows(
  client,
  { stageTable, layerType, homes, filedCount = null },
) {
  const homeList = Object.values(homes);
  const windowParam = 2 + homeList.length * 2;
  const conditions = [];
  const params = [layerType];
  homeList.forEach((home, i) => {
    const base = 2 + i * 2;
    conditions.push(
      `ST_DWithin(ST_Envelope(geom)::geography, ST_SetSRID(ST_MakePoint($${base}, $${base + 1}), 4326)::geography, $${windowParam})`,
    );
    params.push(home.lng, home.lat);
  });
  params.push(FLOOD_RESUME_WINDOW_METRES);
  const seqFilter = filedCount === null ? "" : ` AND seq < $${windowParam + 1}`;
  if (filedCount !== null) params.push(filedCount);
  const { rows } = await client.query(
    `SELECT risk_label, detail, ST_AsGeoJSON(geom) AS geojson FROM ${stageTable}
      WHERE layer_type = $1 AND (${conditions.join(" OR ")})${seqFilter}`,
    params,
  );
  return rows;
}

// --- the per-run handle --------------------------------------------------

// One handle per filing run, owned by the loader's filer. It holds
// the client, the checkpoint row's identity, the seq counter for
// the staging inserts, and the last checkpoint written (which is
// what the failure line's resume note reports).
/**
 * One handle per filing run, owned by the loader's filer. It holds
 * the client, the checkpoint row's identity, the seq counter for
 * the staging inserts, and the last checkpoint written (which is
 * what the failure line's resume note reports).
 *
 * @param {any} client
 * @param {{ loader: string, layerType: string, stageTable: string, liveTable?: string | null, progress?: import("./progress.mjs").ProgressLogger | null, restart?: boolean, diskGate?: { stagedBytes?: number | null, freeBytes?: number | null } | null, backup?: { enabled?: boolean, dir?: string, spawn?: ((args: { table: string, dir: string }) => { spawned: boolean, pid?: number, reason?: string }) | null } | null }} [options]
 *   Step 6 (3 Dec 2026): backup kicks off the compressed copy of
 *   the live table after a successful swap, in the background.
 *   Opt-in — the loader's main run passes backup.enabled; tests
 *   pass a fake spawn or nothing (disabled by default, so a
 *   filing test never spawns a real backup runner).
 */
export function createFloodResume(
  client,
  {
    loader,
    layerType,
    stageTable,
    liveTable = null,
    progress = null,
    restart = false,
    diskGate = null,
    backup = null,
  } = {},
) {
  let seqNext = 0;
  let lastCheckpoint = null;
  // The filed count of the checkpoint this run resumed from —
  // the staged-golden rebuild is capped at it, so rows
  // flushed past the checkpoint are never returned twice.
  let resumedFiledCount = null;
  // Step 6: the post-swap backup copy. Fire-and-forget — the
  // spawn never throws and the copy never blocks the run; a
  // spawn failure is logged by spawnBackupCopy and the run is
  // unaffected. No-op unless the loader opted in AND the live
  // table is one of the two flood tables on the new disk.
  const spawnBackup = () =>
    spawnBackupCopy({
      table: liveTable,
      dir: backup?.dir ?? BACKUP_DIR_DEFAULT,
      progress,
      spawnFn: backup?.spawn ?? null,
      enabled: backup?.enabled ?? false,
    });
  return {
    get loader() {
      return loader;
    },

    // The next seq to assign, and advance past count rows. Rows
    // are assigned their seq at flush time, so the counter only
    // ever advances for rows actually inserted — and on resume it
    // is seeded from the checkpoint, so a re-staged page reuses
    // exactly the seqs its rows already carry.
    takeSeq(count) {
      const base = seqNext;
      seqNext += count;
      return base;
    },

    // Decide, from the run's head (edition + expected) and the
    // staged rows, whether this run resumes or starts from zero.
    // A fresh start clears any staging rows for the layer first:
    // without a checkpoint they belong to no run at all, and a
    // new run must stage onto empty ground, or stale rows would
    // sit under its seqs and pass the swap's staged-count check
    // for data this run never read.
    async prepare({ edition, expected }) {
      // BUG-413: a launch must never die on a missing staging
      // table. The Step-1 disk prep dropped all eight stage
      // tables, and layer 4 failed at filed 0 on the missing
      // flood_climate_stage — no loader created its own. Recreate
      // the table from the migration DDL (in staging_space)
      // when it is gone; a no-op when it is there, so an
      // existing table and its rows are never touched. This
      // runs before anything else here — the restart branch's
      // clearStaging and the checkpoint read both query the
      // stage table, so they would die on a missing one.
      await ensureStageTable(client, stageTable, progress);
      // --restart: the operator's explicit fresh start — discard
      // whatever a previous run left, checkpoint or not, and say so.
      if (restart) {
        await clearStaging(client, stageTable, layerType);
        await clearCheckpoint(client, loader);
        seqNext = 0;
        lastCheckpoint = null;
        resumedFiledCount = null;
        progress?.stage("restart requested — discarding checkpoint and staging · starting from 0");
        return { resumed: false, reason: "restart requested" };
      }
      const checkpoint = await readCheckpoint(client, loader);
      if (!checkpoint) {
        await clearStaging(client, stageTable, layerType);
        seqNext = 0;
        lastCheckpoint = null;
        resumedFiledCount = null;
        return { resumed: false };
      }
      const staged = await stagingCount(client, stageTable, layerType);
      const check = validateCheckpoint({ checkpoint, edition, expected, staged });
      if (!check.resumed) {
        await clearStaging(client, stageTable, layerType);
        await clearCheckpoint(client, loader);
        seqNext = 0;
        lastCheckpoint = null;
        resumedFiledCount = null;
        progress?.stage(`discarding stale checkpoint · ${check.reason} · starting from 0`);
        return { resumed: false, reason: check.reason };
      }
      seqNext = checkpoint.filed_count;
      lastCheckpoint = checkpoint;
      resumedFiledCount = checkpoint.filed_count;
      progress?.stage(
        `resuming from checkpoint · ${formatCount(checkpoint.filed_count)}/${formatCount(checkpoint.expected)} features staged · edition ${checkpoint.edition} · resume from ${formatCount(checkpoint.next_start_index)}`,
      );
      return { resumed: true, checkpoint };
    },

    // Write the checkpoint for a fully staged unit (a page, a
    // fixture part, a block of defence rows) and log the save —
    // one line per committed chunk, never per row. The line is
    // the visible record that the unit is durable now: a kill
    // after this line loses at most the unit in flight.
    async checkpoint({ edition, expected, nextStartIndex, totals, unit = "features" }) {
      const row = {
        loader,
        layerType,
        edition,
        expected,
        nextStartIndex,
        read: totals.read,
        filed: totals.filed,
        geoless: totals.geoless,
        perLabel: totals.perLabel,
      };
      await writeCheckpoint(client, row);
      lastCheckpoint = {
        loader,
        layer_type: layerType,
        edition,
        expected,
        next_start_index: nextStartIndex,
        read_count: totals.read,
        filed_count: totals.filed,
        geoless_count: totals.geoless,
        per_label: totals.perLabel,
      };
      progress?.count({
        label: "checkpoint",
        done: totals.read,
        total: expected,
        unit,
        extra: `staged ${formatCount(totals.filed)} · resume from ${formatCount(nextStartIndex)}`,
      });
    },

    // The staged portion's golden candidates, mapped by the
    // caller (the loader owns the geometry conversion) —
    // capped at the checkpoint this run resumed from, so the
    // interrupted unit's rows are never returned twice.
    async stagedGoldenRows(homes) {
      return stagedGoldenRows(client, {
        stageTable,
        layerType,
        homes,
        filedCount: resumedFiledCount,
      });
    },

    // The failure line's resume note — the phrase after
    // "resume from". It reports the last checkpoint written,
    // so a failure mid-read names the point the next run
    // resumes from, and a failure at the swap names the swap.
    resumeNote() {
      if (!lastCheckpoint) return "the start (nothing staged yet)";
      if (lastCheckpoint.next_start_index >= lastCheckpoint.expected)
        return `the swap — the staged read stands checkpointed (edition ${lastCheckpoint.edition})`;
      return `checkpoint ${formatCount(lastCheckpoint.next_start_index)}/${formatCount(lastCheckpoint.expected)} features (edition ${lastCheckpoint.edition})`;
    },

    // BUG-412: the pre-filing disk gate — measure what filing
    // will cost against what the disk has, before the swap
    // starts. Refuses (DiskGateRefusal) when it does not fit;
    // staging and checkpoint are left intact and no live table
    // is touched. Options pass through to the shared gate
    // (tests pin freeBytes/stagedBytes through them, or
    // through the handle's diskGate option at creation).
    // liveTable names the table being filed into, so the gate
    // measures that table's tablespace disk (follow-up fix,
    // 3 Dec 2026: the flood tables move to live_space on the
    // new disk — measuring the data-root would refuse a
    // filing that fits, or pass one that does not).
    async checkDiskGate(options = {}) {
      return runDiskGate(client, {
        stageTable,
        layerColumn: "layer_type",
        layerValue: layerType,
        liveTable,
        progress,
        loaderName: loader,
        ...(diskGate ?? {}),
        ...options,
      });
    },

    // Clear staging + checkpoint after a successful swap. The
    // guard runs first, outside any transaction: when no other
    // layer shares the table the TRUNCATE + checkpoint delete
    // go in one transaction so the two cannot diverge (the
    // BUG-248 close-out, unchanged); when another layer's rows
    // are present the batched DELETE runs first — each batch
    // its own transaction, so the WAL recycles — and the
    // checkpoint delete follows on its own. A failure in
    // either path must never fail the run — the swap has
    // already committed, and leftovers are discarded by the
    // next run's validation.
    async clear() {
      const shared = await stagingHasOtherLayers(client, stageTable, {
        layerColumn: "layer_type",
        layerValue: layerType,
      });
      if (shared) {
        try {
          const deleted = await clearStagingBatched(client, stageTable, {
            layerColumn: "layer_type",
            layerValue: layerType,
          });
          await clearCheckpoint(client, loader);
          lastCheckpoint = null;
          progress?.stage(
            `staging cleared in batches · ${formatCount(deleted)} rows · checkpoint removed`,
          );
        } catch (error) {
          progress?.stage(
            "staging cleanup failed — left for the next run to discard · " +
              String(error?.message ?? error ?? "").split(/\r?\n/)[0],
          );
        }
      } else {
        try {
          await client.query("BEGIN");
          await client.query(`TRUNCATE ${stageTable}`);
          await clearCheckpoint(client, loader);
          await client.query("COMMIT");
          lastCheckpoint = null;
          progress?.stage("staging cleared · checkpoint removed");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          progress?.stage(
            "staging cleanup failed — left for the next run to discard · " +
              String(error?.message ?? error ?? "").split(/\r?\n/)[0],
          );
        }
      }
      // Step 6: the swap committed, so the live table is new —
      // kick off its compressed backup copy in the background.
      // Runs even when the staging cleanup above failed (the
      // swap already committed; leftovers are the next run's
      // problem, the backup is this table's). Fire-and-forget.
      spawnBackup();
    },
  };
}
