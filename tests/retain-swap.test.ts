import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  dropOldestHeld,
  dropRetained,
  flipBack,
  listRetained,
  markRetainedLanded,
  retainedStands,
  retainLiveTable,
  retainRows,
  retainSkippedByEnv,
  RETAIN_FLOOR_BYTES,
} from "../loaders/retain-swap.mjs";

// The retain helper's own tests, against an in-memory
// stand-in for the pg client that pattern-matches the
// helper's fixed SQL shapes. The live proof against a
// real database is the rehearsal (local-db-spike) and
// the flip-back rehearsal before any real use.

type Row = Record<string, unknown>;

const GB = 1024 ** 3;

class FakeDb {
  tables = new Map<string, Row[]>();
  registry: Row[] = [];
  insertShortfall = 0;
  #snapshot: { tables: Map<string, Row[]>; registry: Row[] } | null = null;

  constructor() {
    this.tables.set("price_paid", [
      { transaction_id: "GUID-1", postcode: "CM3 2JT", price: 588995, source_date: "2023-06-15" },
      { transaction_id: "GUID-2", postcode: "CM3 2JT", price: 651440, source_date: "2023-06-15" },
      { transaction_id: "GUID-3", postcode: "E16 1GN", price: 420000, source_date: "2024-02-01" },
    ]);
  }

  live(): Row[] {
    return this.tables.get("price_paid") as Row[];
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount?: number }> {
    const sql = text.replace(/\s+/g, " ").trim();
    if (sql === "BEGIN") {
      this.#snapshot = {
        tables: new Map([...this.tables.entries()].map(([k, v]) => [k, structuredClone(v)])),
        registry: structuredClone(this.registry),
      };
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      this.#snapshot = null;
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      if (this.#snapshot) {
        this.tables = this.#snapshot.tables;
        this.registry = this.#snapshot.registry;
      }
      this.#snapshot = null;
      return { rows: [] };
    }
    if (sql.includes("FROM pg_class c LEFT JOIN pg_tablespace")) {
      // pg_default: no tablespace, no location.
      return { rows: [{ tablespace: null, location: null }] };
    }
    if (/^SELECT pg_total_relation_size\(\$1\)::bigint AS n$/.test(sql)) {
      const name = params[0] as string;
      const rows = this.tables.get(name) ?? [];
      return { rows: [{ n: rows.length * 400 }] };
    }
    if (
      sql.startsWith(
        "SELECT live_table, retained_name, kind, edition, landed, created_at FROM retained_tables",
      )
    ) {
      const held = this.registry.filter((r) => r.status === "held");
      const rows = sql.includes("AND live_table = $1")
        ? held.filter((r) => r.live_table === params[0])
        : held;
      return { rows: structuredClone(rows) };
    }
    if (sql.startsWith("CREATE TABLE ") && sql.includes(" AS SELECT * FROM price_paid")) {
      const name = sql.slice("CREATE TABLE ".length, sql.indexOf(" AS SELECT"));
      const where = /WHERE (\w+) = ANY\(\$1\)/.exec(sql);
      const source = this.tables.get("price_paid") as Row[];
      const rows = where
        ? source.filter((r) => (params[0] as unknown[]).includes(r[where[1]]))
        : structuredClone(source);
      this.tables.set(name, rows);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT count(*)::bigint AS n FROM ")) {
      const name = sql.slice("SELECT count(*)::bigint AS n FROM ".length);
      return { rows: [{ n: (this.tables.get(name) ?? []).length }] };
    }
    if (sql.startsWith("INSERT INTO retained_tables")) {
      const [live_table, retained_name, kind, key_column, key_values, edition, reason] = params as [
        string,
        string,
        string,
        string | null,
        string[] | null,
        string | null,
        string,
      ];
      this.registry.push({
        live_table,
        retained_name,
        kind,
        key_column,
        key_values,
        edition,
        reason,
        landed: false,
        status: "held",
        created_at: new Date(),
        cleared_at: null,
        cleared_by: null,
      });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE retained_tables SET landed = true")) {
      const row = this.registry.find((r) => r.retained_name === params[0] && r.status === "held");
      if (!row) return { rows: [], rowCount: 0 };
      row.landed = true;
      return { rows: [], rowCount: 1 };
    }
    if (
      sql.startsWith(
        "SELECT live_table, retained_name, kind, key_column, key_values, edition, landed, status FROM retained_tables WHERE retained_name = $1",
      )
    ) {
      const row = this.registry.find((r) => r.retained_name === params[0]);
      return { rows: row ? [structuredClone(row)] : [] };
    }
    if (sql.includes("FROM retained_tables ORDER BY created_at DESC")) {
      return { rows: structuredClone(this.registry).reverse() };
    }
    if (sql.startsWith("DROP TABLE IF EXISTS ")) {
      this.tables.delete(sql.slice("DROP TABLE IF EXISTS ".length));
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE retained_tables") && sql.includes("SET status = $3")) {
      const row = this.registry.find((r) => r.retained_name === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = params[2];
      row.cleared_at = new Date();
      row.cleared_by = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM information_schema.columns")) {
      // The live table's writable columns: the identity
      // column is GENERATED ALWAYS and is never named.
      return {
        rows: [
          { column_name: "transaction_id" },
          { column_name: "postcode" },
          { column_name: "price" },
          { column_name: "source_date" },
        ],
      };
    }
    if (sql === "TRUNCATE price_paid") {
      this.tables.set("price_paid", []);
      return { rows: [] };
    }
    if (
      sql.startsWith("INSERT INTO price_paid (") &&
      sql.includes("SELECT") &&
      sql.includes(" FROM price_paid_retained_")
    ) {
      const name = sql.slice(sql.lastIndexOf(" FROM ") + " FROM ".length);
      const rows = this.tables.get(name) ?? [];
      const live = this.tables.get("price_paid") as Row[];
      live.push(...structuredClone(rows));
      const reported = Math.max(0, rows.length - this.insertShortfall);
      return { rows: [], rowCount: reported };
    }
    if (sql.startsWith("DELETE FROM price_paid WHERE ") && sql.includes(" = ANY($1)")) {
      const key = sql.slice("DELETE FROM price_paid WHERE ".length, sql.indexOf(" = ANY"));
      const values = new Set(params[0] as unknown[]);
      const live = this.tables.get("price_paid") as Row[];
      const before = live.length;
      this.tables.set(
        "price_paid",
        live.filter((r) => !values.has(r[key])),
      );
      return { rows: [], rowCount: before - (this.tables.get("price_paid") as Row[]).length };
    }
    throw new Error(`FakeDb: unhandled SQL: ${sql}`);
  }
}

const ROOMY = () => 100 * GB;

describe("retainLiveTable — the whole-table retain", () => {
  it("copies the live table under a dated name and registers the hold", async () => {
    const db = new FakeDb();
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      reason: "test national pass",
      freeBytes: ROOMY,
      log: () => {},
    });
    expect(retained.skipped).toBe(false);
    expect(retained.retainedName).toMatch(/^price_paid_retained_202\d{5}_\d{6}_[0-9a-f]{4}$/);
    expect(retained.rowCount).toBe(3);
    expect(db.tables.get(retained.retainedName as string)).toEqual(db.live());
    expect(await retainedStands(db as never, "price_paid")).toBe(true);
    const rows = await listRetained(db as never);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      live_table: "price_paid",
      retained_name: retained.retainedName,
      kind: "whole",
      edition: "2026-10-28",
      landed: false,
      status: "held",
    });
  });

  it("a landed copy blocks the next load of the same table until it is cleared", async () => {
    const db = new FakeDb();
    const first = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: () => {},
    });
    await markRetainedLanded(db as never, first.retainedName as string);
    await expect(
      retainLiveTable(db as never, "price_paid", {
        edition: "2026-11-25",
        freeBytes: ROOMY,
        log: () => {},
      }),
    ).rejects.toThrow(/already stands for price_paid/);
    await dropRetained(db as never, first.retainedName as string, { clearedBy: "test" });
    const second = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-11-25",
      freeBytes: ROOMY,
      log: () => {},
    });
    expect(second.retainedName).not.toBe(first.retainedName);
  });

  it("an unlanded copy is cleared by the next retain itself — a killed run's resume does not trip over it", async () => {
    const db = new FakeDb();
    const lines: string[] = [];
    const first = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: (line: string) => lines.push(line),
    });
    // The filing never landed: the copy stands, unlanded.
    const second = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: (line: string) => lines.push(line),
    });
    expect(second.skipped).toBe(false);
    expect(second.retainedName).not.toBe(first.retainedName);
    expect(lines.some((l) => /dropped the unlanded copy/.test(l))).toBe(true);
    const rows = await listRetained(db as never);
    const old = rows.find((r) => r.retained_name === first.retainedName);
    expect(old?.status).toBe("dropped");
    expect(old?.cleared_by).toBe("retain-superseded");
    expect(rows.find((r) => r.retained_name === second.retainedName)?.status).toBe("held");
    expect(db.tables.has(first.retainedName as string)).toBe(false);
  });
});

describe("retainRows — the affected-rows retain", () => {
  it("copies only the affected guids' rows and keeps the guids for the flip-back", async () => {
    const db = new FakeDb();
    const retained = await retainRows(db as never, "price_paid", {
      keyColumn: "transaction_id",
      keyValues: ["GUID-1", "GUID-3"],
      edition: "2026-11-25",
      reason: "test monthly update",
      freeBytes: ROOMY,
      log: () => {},
    });
    expect(retained.skipped).toBe(false);
    expect(retained.rowCount).toBe(2);
    expect(db.tables.get(retained.retainedName as string)?.map((r) => r.transaction_id)).toEqual([
      "GUID-1",
      "GUID-3",
    ]);
    const rows = await listRetained(db as never);
    expect(rows[0]).toMatchObject({
      kind: "rows",
      key_column: "transaction_id",
      key_values: ["GUID-1", "GUID-3"],
    });
  });
});

describe("flipBack — the one named command", () => {
  it("restores the whole table exactly, then the copy is dropped as restored", async () => {
    const db = new FakeDb();
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: () => {},
    });
    // The new filing lands: the live register is replaced.
    db.tables.set("price_paid", [
      { transaction_id: "GUID-9", postcode: "CM3 2JT", price: 700000, source_date: "2026-10-28" },
    ]);
    await markRetainedLanded(db as never, retained.retainedName as string);
    const restored = await flipBack(db as never, retained.retainedName as string, {
      freeBytes: ROOMY,
    });
    expect(restored).toMatchObject({
      liveTable: "price_paid",
      restoredRows: 3,
      edition: "2026-10-28",
      kind: "whole",
    });
    expect(db.live().map((r) => r.transaction_id)).toEqual(["GUID-1", "GUID-2", "GUID-3"]);
    const dropped = await dropRetained(db as never, retained.retainedName as string, {
      clearedBy: "test flip-back",
      status: "restored",
    });
    expect(dropped.liveTable).toBe("price_paid");
    expect(db.tables.has(retained.retainedName as string)).toBe(false);
    expect((await listRetained(db as never))[0].status).toBe("restored");
    expect(await retainedStands(db as never, "price_paid")).toBe(false);
  });

  it("restores the affected rows: the merge's new id goes, the old rows come back, the untouched stay", async () => {
    const db = new FakeDb();
    const retained = await retainRows(db as never, "price_paid", {
      keyColumn: "transaction_id",
      keyValues: ["GUID-1", "GUID-2", "GUID-NEW"],
      edition: "2026-11-25",
      freeBytes: ROOMY,
      log: () => {},
    });
    // The merge lands: GUID-1 amended, GUID-2 deleted, GUID-NEW
    // inserted; GUID-3 untouched.
    db.tables.set("price_paid", [
      { transaction_id: "GUID-1", postcode: "CM3 2JT", price: 999999, source_date: "2026-11-25" },
      { transaction_id: "GUID-3", postcode: "E16 1GN", price: 420000, source_date: "2024-02-01" },
      { transaction_id: "GUID-NEW", postcode: "CM3 2JT", price: 500000, source_date: "2026-11-25" },
    ]);
    await markRetainedLanded(db as never, retained.retainedName as string);
    const restored = await flipBack(db as never, retained.retainedName as string, {
      freeBytes: ROOMY,
    });
    expect(restored).toMatchObject({ restoredRows: 2, kind: "rows" });
    expect(
      db
        .live()
        .map((r) => r.transaction_id)
        .sort(),
    ).toEqual(["GUID-1", "GUID-2", "GUID-3"]);
    expect(db.live().find((r) => r.transaction_id === "GUID-1")?.price).toBe(588995);
    expect(db.live().find((r) => r.transaction_id === "GUID-NEW")).toBeUndefined();
  });

  it("refuses a copy retained for a filing that never landed", async () => {
    const db = new FakeDb();
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: () => {},
    });
    // The swap rolled back: the copy stands, unlanded.
    await expect(
      flipBack(db as never, retained.retainedName as string, { freeBytes: ROOMY }),
    ).rejects.toThrow(/never landed/);
    expect(db.live()).toHaveLength(3);
  });

  it("refuses a copy that is no longer held", async () => {
    const db = new FakeDb();
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: () => {},
    });
    await dropRetained(db as never, retained.retainedName as string, { clearedBy: "test" });
    await expect(
      flipBack(db as never, retained.retainedName as string, { freeBytes: ROOMY }),
    ).rejects.toThrow(/not held/);
  });

  it("rolls the restore back when the count does not match, and the live table is untouched", async () => {
    const db = new FakeDb();
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: () => {},
    });
    db.tables.set("price_paid", [
      { transaction_id: "GUID-9", postcode: "CM3 2JT", price: 700000, source_date: "2026-10-28" },
    ]);
    await markRetainedLanded(db as never, retained.retainedName as string);
    db.insertShortfall = 1;
    await expect(
      flipBack(db as never, retained.retainedName as string, { freeBytes: ROOMY }),
    ).rejects.toThrow(/restored 2 rows against 3 retained/);
    // The transaction rolled back: the new filing still serves.
    expect(db.live().map((r) => r.transaction_id)).toEqual(["GUID-9"]);
    // And the copy still stands, held, for a second attempt.
    expect(await retainedStands(db as never, "price_paid")).toBe(true);
  });
});

describe("the disk floor", () => {
  it("skips retention where the copy would push the disk below 20 GB free, and the filing proceeds", async () => {
    const db = new FakeDb();
    const lines: string[] = [];
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: () => RETAIN_FLOOR_BYTES + 100,
      log: (line: string) => lines.push(line),
    });
    expect(retained.skipped).toBe(true);
    expect(retained.skipReason).toBe("floor");
    expect(retained.retainedName).toBeNull();
    expect(await retainedStands(db as never, "price_paid")).toBe(false);
    expect(lines.some((l) => /SKIPPED/.test(l))).toBe(true);
  });

  it("the early drop clears another table's held copy to make room", async () => {
    const db = new FakeDb();
    // A held copy for a different table, standing oldest.
    db.registry.push({
      live_table: "flood_layers",
      retained_name: "flood_layers_retained_20261028_000000",
      kind: "whole",
      key_column: null,
      key_values: null,
      edition: "2026-10-28",
      reason: "test",
      landed: true,
      status: "held",
      created_at: new Date("2026-10-28T00:00:00.000Z"),
      cleared_at: null,
      cleared_by: null,
    });
    db.tables.set("flood_layers_retained_20261028_000000", [
      { transaction_id: "FLOOD-1", postcode: "CM3 2JT" },
    ]);
    let calls = 0;
    const lines: string[] = [];
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: () => {
        calls += 1;
        // Room only after the early drop lands.
        return calls === 1 ? RETAIN_FLOOR_BYTES + 100 : 100 * GB;
      },
      log: (line: string) => lines.push(line),
    });
    expect(retained.skipped).toBe(false);
    expect(retained.droppedEarly).toEqual(["flood_layers_retained_20261028_000000"]);
    expect(db.tables.has("flood_layers_retained_20261028_000000")).toBe(false);
    expect(lines.some((l) => /early drop/.test(l))).toBe(true);
    expect(
      (await listRetained(db as never)).find(
        (r) => r.retained_name === "flood_layers_retained_20261028_000000",
      )?.status,
    ).toBe("dropped");
  });

  it("dropOldestHeld answers null where no held copy stands", async () => {
    const db = new FakeDb();
    expect(await dropOldestHeld(db as never)).toBeNull();
  });
});

describe("the CMNH_NO_RETAIN opt-out (BUG-487)", () => {
  const NO_RETAIN = { CMNH_NO_RETAIN: "1" } as Record<string, string | undefined>;

  it("the switch reads 1/true/yes as on and 0/false/unset as off", () => {
    expect(retainSkippedByEnv({ CMNH_NO_RETAIN: "1" })).toBe(true);
    expect(retainSkippedByEnv({ CMNH_NO_RETAIN: "true" })).toBe(true);
    expect(retainSkippedByEnv({ CMNH_NO_RETAIN: "YES" })).toBe(true);
    expect(retainSkippedByEnv({ CMNH_NO_RETAIN: "0" })).toBe(false);
    expect(retainSkippedByEnv({ CMNH_NO_RETAIN: "false" })).toBe(false);
    expect(retainSkippedByEnv({})).toBe(false);
  });

  it("retainLiveTable skips loudly, retains nothing and registers nothing", async () => {
    const db = new FakeDb();
    const lines: string[] = [];
    const retained = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      env: NO_RETAIN,
      log: (line: string) => lines.push(line),
    });
    expect(retained).toMatchObject({
      skipped: true,
      skipReason: "no-retain",
      retainedName: null,
      rowCount: 0,
    });
    expect([...db.tables.keys()]).toEqual(["price_paid"]);
    expect(await listRetained(db as never)).toHaveLength(0);
    expect(await retainedStands(db as never, "price_paid")).toBe(false);
    expect(lines.some((l) => /SKIPPED for price_paid — CMNH_NO_RETAIN is set/.test(l))).toBe(true);
  });

  it("retainRows skips the same way", async () => {
    const db = new FakeDb();
    const lines: string[] = [];
    const retained = await retainRows(db as never, "price_paid", {
      keyColumn: "transaction_id",
      keyValues: ["GUID-1"],
      edition: "2026-11-25",
      freeBytes: ROOMY,
      env: NO_RETAIN,
      log: (line: string) => lines.push(line),
    });
    expect(retained).toMatchObject({ skipped: true, skipReason: "no-retain", retainedName: null });
    expect([...db.tables.keys()]).toEqual(["price_paid"]);
    expect(await listRetained(db as never)).toHaveLength(0);
    expect(lines.some((l) => /SKIPPED for price_paid — CMNH_NO_RETAIN is set/.test(l))).toBe(true);
  });

  it("a second fixture load does not trip on the first load's landed copy — and the hold still stands after it", async () => {
    const db = new FakeDb();
    const first = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      log: () => {},
    });
    await markRetainedLanded(db as never, first.retainedName as string);
    // The second load in the same CI job: skipped, not refused.
    const lines: string[] = [];
    const second = await retainLiveTable(db as never, "price_paid", {
      edition: "2026-10-28",
      freeBytes: ROOMY,
      env: NO_RETAIN,
      log: (line: string) => lines.push(line),
    });
    expect(second.skipped).toBe(true);
    expect(second.skipReason).toBe("no-retain");
    expect(lines.some((l) => /SKIPPED for price_paid — CMNH_NO_RETAIN is set/.test(l))).toBe(true);
    // The first load's hold still stands, and a real third
    // load (no opt-out) is still refused.
    expect(await retainedStands(db as never, "price_paid")).toBe(true);
    await expect(
      retainLiveTable(db as never, "price_paid", {
        edition: "2026-11-25",
        freeBytes: ROOMY,
        log: () => {},
      }),
    ).rejects.toThrow(/already stands for price_paid/);
  });

  it("the golden replay spawns its loaders with the opt-out set (BUG-487 follow-up, CI #484)", async () => {
    // The replay's beforeAll spawns load-sold-prices.mjs as a
    // bare child process — the one direct loader invocation
    // the first fix-up missed. Without the flag in the env it
    // builds, the replay trips on the M4.2 fixture step's
    // landed retained copy, exactly as CI #484 did. This test
    // guards the wiring itself: no database is involved, so
    // it reads the replay file and asserts the flag rides the
    // env every loader spawn in it inherits.
    const source = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "golden-replay.test.ts"),
      "utf8",
    );
    expect(source).toContain('const env = { ...process.env, CMNH_NO_RETAIN: "1" };');
    expect(source).not.toMatch(/const env = \{ \.\.\.process\.env \};/);
  });

  it("the e2e serve script sets the opt-out on the env the served app inherits (BUG-487 round 4)", async () => {
    // The served app is spawned from e2e/serve-e2e.mjs with
    // env: process.env — the one runtime spawn the earlier
    // fix-ups missed. Without the flag set on process.env
    // before the spawn, the first runtime cold load in the
    // regression suite leaves a landed retained copy standing
    // and the next runtime load throws on the hold, so the
    // sold section serves "still being gathered" and the
    // second visit never serves the filed answer
    // (e2e/cold.e2e.ts:330). This test guards the wiring
    // itself: no database is involved, so it reads the serve
    // script and asserts the flag is set on the env the app
    // spawn inherits.
    const source = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "..", "e2e", "serve-e2e.mjs"),
      "utf8",
    );
    expect(source).toContain('process.env.CMNH_NO_RETAIN = "1";');
    expect(source).toContain("env: process.env,");
    expect(source).toMatch(/process\.env\.CMNH_NO_RETAIN = "1";[\s\S]*spawn\(/);
  });

  it("the served app's on-demand sold-prices spawn skips retention (founder ruling, 14 Dec 2026)", async () => {
    // lib/sold-prices.ts loadPostcode spawns the loader
    // when a visitor checks a never-filed postcode. The
    // founder ruled on-demand legacy loads skip retention:
    // without the flag the load leaves a person-cleared
    // hold standing and a second visitor's cold load for a
    // different postcode fails until it is cleared
    // (BUG-487). This test guards the wiring itself: no
    // database is involved, so it reads the source and
    // asserts the flag rides the env the loader spawn
    // inherits.
    const source = await readFile(
      join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "sold-prices.ts"),
      "utf8",
    );
    expect(source).toContain(
      'env: { ...process.env, DATABASE_URL: databaseUrl, CMNH_NO_RETAIN: "1" },',
    );
  });
});
