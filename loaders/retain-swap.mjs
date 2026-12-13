// The retain helper (the safety build, 13 Dec 2026):
// keep the old copy after a loader switch lands.
//
// After a switch, the old table is kept under a dated
// name for 24–48 hours while end-to-end tests run and
// Sentry is watched. If anything is wrong, ONE named
// command flips the site back to the old copy. If good,
// the old copy is dropped. The hold is person-cleared,
// never a blind timer — and it blocks the next load of
// the same table until it is cleared.
//
// THE SHAPE: one shared helper, wired into one loader
// family at a time (sold prices first). Two retain
// kinds:
//   - 'whole': the full live table, taken before a
//     national-pass swap (TRUNCATE + INSERT SELECT).
//   - 'rows': the affected rows only, taken before a
//     monthly-update merge (delete-by-guids + insert).
//     The flip-back deletes by the stored key values,
//     then re-inserts the retained rows.
//
// THE REGISTRY (migration 0054, retained_tables): one
// row per retained copy — the live table, the dated
// copy's name, the kind, the key, the filing's
// edition, whether the filing landed, and the hold's
// standing. A filing that never landed (its swap
// rolled back) leaves a copy with landed=false: the
// flip-back refuses it — there is nothing to flip
// back to — and the next retain drops it itself (it
// is the live register, so there is nothing to keep).
// A LANDED copy is the hold: it blocks the next load
// of the same table until a person clears it.
//
// TABLESPACE-AGNOSTIC: the retained copy is created in
// the live table's own tablespace (read off the live
// table at retain time), so the mechanism works whether
// or not the tablespace move has run. The disk floor is
// measured on that tablespace's disk.
//
// DISK FLOOR: a retained copy never pushes its disk
// below RETAIN_FLOOR_BYTES free. Where it would, the
// oldest held copies are dropped early, with a warning
// (the drop is the remedy, not a failure). Where even
// an empty hold cannot make room, the filing proceeds
// WITHOUT retention and says so loudly — a filing must
// never be blocked by its own safety copy.
//
// THE FIXTURE OPT-OUT (BUG-487, 13 Dec 2026): a
// fixture or seed load sets CMNH_NO_RETAIN, and the
// retain is skipped — loudly, before the hold is even
// checked — so a second fixture load in the same job
// never trips on the first load's landed copy. The
// fixture database is throwaway; real loads never set
// it, so the hold still blocks a real next load until
// a person clears it.
//
// The flip-back is a named command (scripts/
// retained-tables.mjs), rehearsed on a throwaway
// database before it is ever run against a live one.

import { randomBytes } from "node:crypto";

import {
  formatBytes,
  freeBytesOn,
  resolveLiveDir,
  resolveLiveTablespace,
  resolveWalDir,
} from "./disk-gate.mjs";

// The floor: a retained copy never pushes its disk
// below this much free space.
export const RETAIN_FLOOR_BYTES = 20 * 1024 ** 3;
// The flip-back's margin: the re-insert's WAL and the
// new rows' data each need the retained copy's size
// again, plus this margin, on their own disks.
export const RETAIN_FLIP_MARGIN_BYTES = 5 * 1024 ** 3;
// A rows-retain's size estimate, per pre-existing row
// (price_paid rows average ~350 bytes; the floor check
// runs on the estimate, the log carries the measured
// size after the copy lands).
export const RETAIN_ROW_BYTES_ESTIMATE = 400;

const IDENT = /^[a-z_][a-z0-9_]*$/;

// The fixture/seed opt-out (BUG-487): "1", "true" or
// "yes" (any case) skip the retain; anything else —
// including unset, "0" and "false" — retains. The env
// rides as an option so the tests can pass a fake one
// without touching the process environment.
/**
 * @param {Record<string, string | undefined>} [env]
 */
export function retainSkippedByEnv(env = process.env) {
  const value = env.CMNH_NO_RETAIN;
  return typeof value === "string" && ["1", "true", "yes"].includes(value.toLowerCase());
}

function assertIdent(name, what) {
  if (!IDENT.test(name))
    throw new Error(`retain: ${what} ${JSON.stringify(name)} is not a plain identifier`);
}

function retainedNameFor(liveTable, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  // The four hex digits keep the name unique where two
  // retains land in the same second — the registry's
  // UNIQUE on retained_name would refuse a bare repeat,
  // and a re-retain right after a drop is exactly that.
  return `${liveTable}_retained_${stamp.slice(0, 8)}_${stamp.slice(8)}_${randomBytes(2).toString("hex")}`;
}

async function tableBytes(client, table) {
  const { rows } = await client.query(`SELECT pg_total_relation_size($1)::bigint AS n`, [table]);
  return Number(rows[0]?.n ?? 0);
}

async function heldCopies(client, liveTable = null) {
  const { rows } = await client.query(
    liveTable === null
      ? `SELECT live_table, retained_name, kind, edition, landed, created_at FROM retained_tables
          WHERE status = 'held' ORDER BY created_at ASC`
      : `SELECT live_table, retained_name, kind, edition, landed, created_at FROM retained_tables
          WHERE status = 'held' AND live_table = $1 ORDER BY created_at ASC`,
    liveTable === null ? [] : [liveTable],
  );
  return rows;
}

// The hold, before a retain. A LANDED copy blocks the
// next load until a person clears it — the new register
// is guarded and unproven. An UNLANDED copy is the live
// register itself (its filing never landed, and the hold
// blocks any other filing since), so the next retain
// drops it and takes a fresh one — a killed run's
// resume must not trip over its own unlanded copy.
// The registry keeps the history either way.
async function clearUnlandedOrRefuse(client, liveTable, { log }) {
  const held = await heldCopies(client, liveTable);
  const landed = held.find((copy) => copy.landed);
  if (landed) {
    throw new Error(
      `retain: a retained copy already stands for ${liveTable} — clear it (flip-back or drop) before loading it again`,
    );
  }
  for (const copy of held) {
    await dropRetained(client, copy.retained_name, { clearedBy: "retain-superseded" });
    log(
      `retain: dropped the unlanded copy ${copy.retained_name} — its filing never landed, so it is the live register itself`,
    );
  }
}

export async function retainedStands(client, liveTable) {
  return (await heldCopies(client, liveTable)).length > 0;
}

/**
 * @param {any} client
 * @returns {Promise<any[]>}
 */
export async function listRetained(client) {
  const { rows } = await client.query(
    `SELECT live_table, retained_name, kind, key_column, edition, reason, landed, status,
            created_at, cleared_at, cleared_by
       FROM retained_tables ORDER BY created_at DESC`,
  );
  return rows;
}

// Drop the oldest held copy (any table), for the floor
// check's early drop. Answers its name, or null where
// no held copy stands.
/**
 * @param {any} client
 * @param {{ clearedBy?: string }} [options]
 * @returns {Promise<string | null>}
 */
export async function dropOldestHeld(client, { clearedBy = "retain-floor" } = {}) {
  const held = await heldCopies(client);
  const oldest = held[0];
  if (!oldest) return null;
  await dropRetained(client, oldest.retained_name, { clearedBy });
  return oldest.retained_name;
}

async function makeRoom(client, dir, neededBytes, { log, freeBytes = freeBytesOn }) {
  // Free bytes on the copy's disk, less the floor.
  // Where the copy fits, nothing is dropped.
  const free = freeBytes(dir);
  if (free - neededBytes >= RETAIN_FLOOR_BYTES) return { droppedEarly: [], free };
  // Where it does not fit, the oldest held copies go
  // first — the floor's remedy — until it fits or no
  // held copy stands.
  const droppedEarly = [];
  let room = free;
  while (room - neededBytes < RETAIN_FLOOR_BYTES) {
    const dropped = await dropOldestHeld(client);
    if (!dropped) break;
    droppedEarly.push(dropped);
    room = freeBytes(dir);
  }
  if (droppedEarly.length > 0) {
    log(
      `retain: early drop — ${droppedEarly.length} held ${droppedEarly.length === 1 ? "copy" : "copies"} dropped to make room (${droppedEarly.join(", ")})`,
    );
  }
  return { droppedEarly, free: room };
}

async function tablespaceClause(client, liveTable) {
  const { tablespace } = await resolveLiveTablespace(client, liveTable);
  if (!tablespace || tablespace === "pg_default") return "";
  assertIdent(tablespace, "tablespace");
  return ` TABLESPACE ${tablespace}`;
}

async function registerRetained(client, input) {
  await client.query(
    `INSERT INTO retained_tables
       (live_table, retained_name, kind, key_column, key_values, edition, reason, landed, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'held')`,
    [
      input.liveTable,
      input.retainedName,
      input.kind,
      input.keyColumn ?? null,
      input.keyValues ?? null,
      input.edition ?? null,
      input.reason ?? "",
    ],
  );
}

// The whole-table retain, before a national-pass swap.
// The copy is committed before the swap starts (its
// own implicit transaction), so a swap that rolls back
// leaves the copy standing with landed=false — and the
// disk gate that follows measures free space with the
// copy already on disk.
/**
 * @param {any} client
 * @param {string} liveTable
 * @param {{ edition?: string | null, reason?: string, log?: (line: string) => void, freeBytes?: (dir: string) => number, env?: Record<string, string | undefined> }} options
 * @returns {Promise<{ retainedName: string | null, rowCount: number, sizeBytes: number, droppedEarly: string[], skipped: boolean, skipReason: string | null }>}
 */
export async function retainLiveTable(
  client,
  liveTable,
  {
    edition = null,
    reason = "",
    log = (line) => console.warn(line),
    freeBytes = freeBytesOn,
    env = process.env,
  } = {},
) {
  assertIdent(liveTable, "live table");
  // The opt-out (BUG-487) is checked FIRST, before the
  // hold — a second fixture load in the same job must not
  // trip on the first load's landed copy.
  if (retainSkippedByEnv(env)) {
    log(
      `retain: SKIPPED for ${liveTable} — CMNH_NO_RETAIN is set (fixture or seed load; no copy retained, no hold)`,
    );
    return {
      retainedName: null,
      rowCount: 0,
      sizeBytes: 0,
      droppedEarly: [],
      skipped: true,
      skipReason: "no-retain",
    };
  }
  await clearUnlandedOrRefuse(client, liveTable, { log });
  const retainedName = retainedNameFor(liveTable);
  const size = await tableBytes(client, liveTable);
  const { dir } = await resolveLiveDir(client, { liveTable });
  const { droppedEarly } = await makeRoom(client, dir, size, { log, freeBytes });
  const freeAfter = freeBytes(dir);
  if (freeAfter - size < RETAIN_FLOOR_BYTES) {
    // No room even with an empty hold: the filing
    // proceeds WITHOUT retention, and says so loudly.
    // Blocking a national filing on its safety copy
    // would be the worse failure.
    log(
      `retain: SKIPPED for ${liveTable} — ${formatBytes(size)} would push ${dir} below the ${formatBytes(RETAIN_FLOOR_BYTES)} floor (${formatBytes(freeAfter)} free) and no held copy stands to drop early`,
    );
    return {
      retainedName: null,
      rowCount: 0,
      sizeBytes: size,
      droppedEarly,
      skipped: true,
      skipReason: "floor",
    };
  }
  const clause = await tablespaceClause(client, liveTable);
  await client.query(`CREATE TABLE ${retainedName}${clause} AS SELECT * FROM ${liveTable}`);
  const { rows } = await client.query(`SELECT count(*)::bigint AS n FROM ${retainedName}`);
  const rowCount = Number(rows[0]?.n ?? 0);
  await registerRetained(client, {
    liveTable,
    retainedName,
    kind: "whole",
    edition,
    reason,
  });
  return {
    retainedName,
    rowCount,
    sizeBytes: size,
    droppedEarly,
    skipped: false,
    skipReason: null,
  };
}

// The affected-rows retain, before a monthly-update
// merge. keyValues are the merge's guids (transaction
// ids); the retained copy holds the pre-existing rows
// for those guids, and the registry keeps the guids so
// the flip-back can delete the merge's rows — including
// ids the merge INSERTED, which the retained copy
// cannot name.
/**
 * @param {any} client
 * @param {string} liveTable
 * @param {{ keyColumn: string, keyValues: unknown[], edition?: string | null, reason?: string, log?: (line: string) => void, freeBytes?: (dir: string) => number, env?: Record<string, string | undefined> }} options
 * @returns {Promise<{ retainedName: string | null, rowCount: number, sizeBytes: number, droppedEarly: string[], skipped: boolean, skipReason: string | null }>}
 */
export async function retainRows(
  client,
  liveTable,
  {
    keyColumn,
    keyValues,
    edition = null,
    reason = "",
    log = (line) => console.warn(line),
    freeBytes = freeBytesOn,
    env = process.env,
  } = {},
) {
  assertIdent(liveTable, "live table");
  assertIdent(keyColumn, "key column");
  if (!Array.isArray(keyValues) || keyValues.length === 0) {
    throw new Error("retain: a rows retain needs the merge's key values");
  }
  // The opt-out (BUG-487) is checked FIRST, before the
  // hold — a second fixture load in the same job must not
  // trip on the first load's landed copy.
  if (retainSkippedByEnv(env)) {
    log(
      `retain: SKIPPED for ${liveTable} — CMNH_NO_RETAIN is set (fixture or seed load; no copy retained, no hold)`,
    );
    return {
      retainedName: null,
      rowCount: 0,
      sizeBytes: 0,
      droppedEarly: [],
      skipped: true,
      skipReason: "no-retain",
    };
  }
  await clearUnlandedOrRefuse(client, liveTable, { log });
  const retainedName = retainedNameFor(liveTable);
  const { rows: countRows } = await client.query(
    `SELECT count(*)::bigint AS n FROM ${liveTable} WHERE ${keyColumn} = ANY($1)`,
    [keyValues],
  );
  const affected = Number(countRows[0]?.n ?? 0);
  const estimated = affected * RETAIN_ROW_BYTES_ESTIMATE;
  const { dir } = await resolveLiveDir(client, { liveTable });
  const { droppedEarly } = await makeRoom(client, dir, estimated, { log, freeBytes });
  const freeAfter = freeBytes(dir);
  if (freeAfter - estimated < RETAIN_FLOOR_BYTES) {
    log(
      `retain: SKIPPED for ${liveTable} — ~${formatBytes(estimated)} for ${affected} affected rows would push ${dir} below the ${formatBytes(RETAIN_FLOOR_BYTES)} floor (${formatBytes(freeAfter)} free) and no held copy stands to drop early`,
    );
    return {
      retainedName: null,
      rowCount: 0,
      sizeBytes: estimated,
      droppedEarly,
      skipped: true,
      skipReason: "floor",
    };
  }
  const clause = await tablespaceClause(client, liveTable);
  await client.query(
    `CREATE TABLE ${retainedName}${clause} AS SELECT * FROM ${liveTable} WHERE ${keyColumn} = ANY($1)`,
    [keyValues],
  );
  const { rows } = await client.query(`SELECT count(*)::bigint AS n FROM ${retainedName}`);
  const rowCount = Number(rows[0]?.n ?? 0);
  await registerRetained(client, {
    liveTable,
    retainedName,
    kind: "rows",
    keyColumn,
    keyValues,
    edition,
    reason,
  });
  return {
    retainedName,
    rowCount,
    sizeBytes: await tableBytes(client, retainedName),
    droppedEarly,
    skipped: false,
    skipReason: null,
  };
}

// The filing landed: the copy's hold now guards the
// new register. Called after the swap or merge commits.
/**
 * @param {any} client
 * @param {string} retainedName
 */
export async function markRetainedLanded(client, retainedName) {
  const { rowCount } = await client.query(
    `UPDATE retained_tables SET landed = true WHERE retained_name = $1 AND status = 'held'`,
    [retainedName],
  );
  if (rowCount !== 1) throw new Error(`retain: no held copy named ${retainedName} to mark landed`);
}

async function heldCopy(client, retainedName) {
  const { rows } = await client.query(
    `SELECT live_table, retained_name, kind, key_column, key_values, edition, landed, status
       FROM retained_tables WHERE retained_name = $1`,
    [retainedName],
  );
  const row = rows[0];
  if (!row) throw new Error(`retain: no retained copy named ${retainedName}`);
  return row;
}

// The live table's writable columns, in order —
// every column that is neither an identity column
// nor a computed one. The flip-back's re-insert names
// them explicitly: the live register's identity column
// (price_paid.id) is GENERATED ALWAYS, so `INSERT ...
// SELECT *` from a retained copy — which carries the
// old ids — is refused ("cannot insert a non-DEFAULT
// value into column id"). The trap is that
// information_schema's is_generated covers computed
// columns only (like geom), NOT identity columns —
// those are is_identity = 'YES' — so both predicates
// are needed. The ids are a surrogate no query reads
// by (no foreign key references price_paid), so the
// restored rows take fresh ones.
async function writableColumns(client, liveTable) {
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
        AND is_identity = 'NO' AND is_generated = 'NEVER'
      ORDER BY ordinal_position`,
    [liveTable],
  );
  const columns = rows.map((row) => row.column_name);
  for (const column of columns) assertIdent(column, "column");
  if (columns.length === 0) throw new Error(`retain: ${liveTable} has no writable columns`);
  return columns;
}

async function flipBackGuard(client, retainedName) {
  const copy = await heldCopy(client, retainedName);
  if (copy.status !== "held") {
    throw new Error(
      `retain: ${retainedName} is ${copy.status}, not held — nothing to flip back to`,
    );
  }
  if (!copy.landed) {
    throw new Error(
      `retain: ${retainedName} was retained for a filing that never landed — flip-back refuses it; drop the copy instead`,
    );
  }
  return copy;
}

// The flip-back's disk check: the re-insert needs the
// retained copy's size again on the live table's disk
// (the old rows still occupy their space until the
// transaction commits) and on the WAL disk, each plus
// the margin.
async function checkFlipRoom(client, liveTable, retainedName, { freeBytes = freeBytesOn } = {}) {
  const size = await tableBytes(client, retainedName);
  const { dir: liveDir } = await resolveLiveDir(client, { liveTable });
  const { dir: walDir } = resolveWalDir();
  const liveFree = freeBytes(liveDir);
  const walFree = freeBytes(walDir);
  if (liveFree - size < RETAIN_FLIP_MARGIN_BYTES) {
    throw new Error(
      `retain: flip-back refuses — ${liveDir} holds ${formatBytes(liveFree)} free and the restore needs ${formatBytes(size)} plus the ${formatBytes(RETAIN_FLIP_MARGIN_BYTES)} margin`,
    );
  }
  if (walFree - size < RETAIN_FLIP_MARGIN_BYTES) {
    throw new Error(
      `retain: flip-back refuses — the WAL disk ${walDir} holds ${formatBytes(walFree)} free and the restore needs ${formatBytes(size)} plus the ${formatBytes(RETAIN_FLIP_MARGIN_BYTES)} margin`,
    );
  }
  return size;
}

// Restore a whole-table copy: the live table becomes
// the retained copy again, in one transaction —
// TRUNCATE, re-insert, count check, commit — or the
// whole restore rolls back.
/**
 * @param {any} client
 * @param {string} retainedName
 * @param {{ freeBytes?: (dir: string) => number }} [options]
 * @returns {Promise<{ liveTable: string, restoredRows: number, sizeBytes: number, edition: unknown, kind: string }>}
 */
export async function flipBackWhole(client, retainedName, { freeBytes = freeBytesOn } = {}) {
  const copy = await flipBackGuard(client, retainedName);
  const liveTable = copy.live_table;
  assertIdent(liveTable, "live table");
  assertIdent(retainedName, "retained table");
  const size = await checkFlipRoom(client, liveTable, retainedName, { freeBytes });
  const { rows: countRows } = await client.query(
    `SELECT count(*)::bigint AS n FROM ${retainedName}`,
  );
  const retainedRows = Number(countRows[0]?.n ?? 0);
  const columns = await writableColumns(client, liveTable);
  const columnList = columns.map((c) => `"${c}"`).join(", ");
  try {
    await client.query("BEGIN");
    await client.query(`TRUNCATE ${liveTable}`);
    const inserted = await client.query(
      `INSERT INTO ${liveTable} (${columnList}) SELECT ${columnList} FROM ${retainedName}`,
    );
    if (inserted.rowCount !== retainedRows) {
      throw new Error(
        `retain: flip-back restored ${inserted.rowCount} rows against ${retainedRows} retained — rolling back`,
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return {
    liveTable,
    restoredRows: retainedRows,
    sizeBytes: size,
    edition: copy.edition,
    kind: copy.kind,
  };
}

// Restore an affected-rows copy: delete the merge's
// rows by the stored key values (including ids the
// merge inserted), then re-insert the retained rows —
// in one transaction, with the same count check.
/**
 * @param {any} client
 * @param {string} retainedName
 * @param {{ freeBytes?: (dir: string) => number }} [options]
 * @returns {Promise<{ liveTable: string, restoredRows: number, sizeBytes: number, edition: unknown, kind: string }>}
 */
export async function flipBackRows(client, retainedName, { freeBytes = freeBytesOn } = {}) {
  const copy = await flipBackGuard(client, retainedName);
  const liveTable = copy.live_table;
  const keyColumn = copy.key_column;
  const keyValues = copy.key_values ?? [];
  assertIdent(liveTable, "live table");
  assertIdent(retainedName, "retained table");
  assertIdent(keyColumn, "key column");
  if (keyValues.length === 0) {
    throw new Error(`retain: ${retainedName} holds no key values — cannot flip its rows back`);
  }
  const size = await checkFlipRoom(client, liveTable, retainedName, { freeBytes });
  const { rows: countRows } = await client.query(
    `SELECT count(*)::bigint AS n FROM ${retainedName}`,
  );
  const retainedRows = Number(countRows[0]?.n ?? 0);
  const columns = await writableColumns(client, liveTable);
  const columnList = columns.map((c) => `"${c}"`).join(", ");
  try {
    await client.query("BEGIN");
    await client.query(`DELETE FROM ${liveTable} WHERE ${keyColumn} = ANY($1)`, [keyValues]);
    const inserted = await client.query(
      `INSERT INTO ${liveTable} (${columnList}) SELECT ${columnList} FROM ${retainedName}`,
    );
    if (inserted.rowCount !== retainedRows) {
      throw new Error(
        `retain: flip-back restored ${inserted.rowCount} rows against ${retainedRows} retained — rolling back`,
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return {
    liveTable,
    restoredRows: retainedRows,
    sizeBytes: size,
    edition: copy.edition,
    kind: copy.kind,
  };
}

// Flip a copy back, by its kind — the CLI's one call.
/**
 * @param {any} client
 * @param {string} retainedName
 * @param {{ freeBytes?: (dir: string) => number }} [options]
 * @returns {Promise<{ liveTable: string, restoredRows: number, sizeBytes: number, edition: unknown, kind: string }>}
 */
export async function flipBack(client, retainedName, { freeBytes = freeBytesOn } = {}) {
  const copy = await heldCopy(client, retainedName);
  if (copy.kind === "whole") return flipBackWhole(client, retainedName, { freeBytes });
  if (copy.kind === "rows") return flipBackRows(client, retainedName, { freeBytes });
  throw new Error(`retain: ${retainedName} has unknown kind ${JSON.stringify(copy.kind)}`);
}

// Drop a retained copy and clear its hold. The copy's
// table is dropped first; the registry row keeps the
// history (status 'dropped', when and by whom). A copy
// dropped after a flip-back carries status 'restored',
// so the history still says the old copy was the one
// the site went back to.
/**
 * @param {any} client
 * @param {string} retainedName
 * @param {{ clearedBy?: string, status?: string }} [options]
 * @returns {Promise<{ liveTable: string, retainedName: string }>}
 */
export async function dropRetained(
  client,
  retainedName,
  { clearedBy = "person", status = "dropped" } = {},
) {
  assertIdent(retainedName, "retained table");
  const copy = await heldCopy(client, retainedName);
  if (copy.status !== "held") {
    throw new Error(`retain: ${retainedName} is ${copy.status}, not held — nothing to drop`);
  }
  await client.query(`DROP TABLE IF EXISTS ${retainedName}`);
  await client.query(
    `UPDATE retained_tables
        SET status = $3, cleared_at = now(), cleared_by = $2
      WHERE retained_name = $1`,
    [retainedName, clearedBy, status],
  );
  return { liveTable: copy.live_table, retainedName };
}
