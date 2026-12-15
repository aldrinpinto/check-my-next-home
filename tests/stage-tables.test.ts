import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createProgressLogger } from "../loaders/progress.mjs";
import { createFloodResume } from "../loaders/flood-resume.mjs";
import { createLoaderResume } from "../loaders/loader-resume.mjs";
import { STAGE_TABLESPACE, STAGE_TABLE_DDL, ensureStageTable } from "../loaders/stage-tables.mjs";

// BUG-413 — the loaders self-repair a missing staging table.
//
// The Step-1 disk-replacement prep dropped all eight staging
// tables, and layer 4 failed at filed 0 with `relation
// "flood_climate_stage" does not exist`. The flood loaders
// never created their own stage tables, so prepare() in both
// resume modules now recreates a missing one from the DDL
// registry (loaders/stage-tables.mjs) before touching it.
//
// This file proves three things, in that order: the
// registry's DDL is the migrations' DDL (re-parsed here,
// independently of the generator, and compared field by
// field); ensureStageTable creates a missing table and
// leaves an existing one alone; and prepare() in both
// resume modules recreates a missing stage table and then
// proceeds, instead of dying on it.

const MIGRATIONS_DIR = join(process.cwd(), "db", "migrations");
const LOADERS_DIR = join(process.cwd(), "loaders");
const CHECKPOINT_TABLES = new Set(["loader_checkpoint", "flood_loader_checkpoint"]);

// --- an independent re-parse of the migrations -------------------------

// Find each CREATE TABLE and its column list by matching
// parens, skipping string literals (with '' escapes) and
// comments, so a paren inside a CHECK or a regex never
// closes the list. Written fresh here — it shares no code
// with the generator in /tmp/gen-stage-tables.mjs — so a
// generator bug and a hand edit both show up as a mismatch.
function migrationCreates(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /CREATE TABLE (?:IF NOT EXISTS )?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const name = m[1];
    let depth = 0;
    let i = m.index + m[0].length - 1; // the "("
    const start = i + 1;
    let end = -1;
    while (i < sql.length) {
      const c = sql[i];
      if (c === "'") {
        i += 1;
        while (i < sql.length) {
          if (sql[i] === "'") {
            if (sql[i + 1] === "'") {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (c === '"') {
        i += 1;
        while (i < sql.length && sql[i] !== '"') i += 1;
        i += 1;
        continue;
      }
      if (c === "-" && sql[i + 1] === "-") {
        while (i < sql.length && sql[i] !== "\n") i += 1;
        continue;
      }
      if (c === "(") depth += 1;
      if (c === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
      i += 1;
    }
    expect(end, `unbalanced parens in CREATE TABLE ${name}`).toBeGreaterThan(0);
    out.set(name, sql.slice(start, end));
  }
  return out;
}

function migrationIndexes(sql: string): Map<string, string> {
  // Index name -> full CREATE INDEX statement. The index
  // column lists here are single columns, so [^)]* is enough.
  const out = new Map<string, string>();
  const re =
    /CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?([A-Za-z_][A-Za-z0-9_]*)\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const unique = m[1] ? "UNIQUE " : "";
    out.set(m[2], `CREATE ${unique}INDEX IF NOT EXISTS ${m[2]} ON ${m[3]} (${m[4].trim()})`);
  }
  return out;
}

function readMigration(file: string): string {
  return readFileSync(join(MIGRATIONS_DIR, file), "utf8");
}

function normalize(sql: string): string {
  return sql
    .replace(/CREATE TABLE (?:IF NOT EXISTS )?/i, "CREATE TABLE ")
    .replace(/\s+TABLESPACE\s+[A-Za-z_][A-Za-z0-9_]*/i, "")
    .replace(/;\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

describe("BUG-413 — the stage-table DDL registry matches the migrations", () => {
  const migrationSql = [
    "0047_flood_resume_staging.sql",
    "0048_loader_resume_staging.sql",
    "0058_organisation_bridge.sql",
  ].map(readMigration);
  const creates = new Map<string, string>();
  const indexes = new Map<string, string>();
  for (const sql of migrationSql) {
    for (const [name, columns] of migrationCreates(sql)) creates.set(name, columns);
    for (const [name, statement] of migrationIndexes(sql)) indexes.set(name, statement);
  }

  it("covers exactly the stage tables in migrations 0047/0048/0058", () => {
    // 0058 also creates the live organisation_bridge table,
    // which is not a stage table and belongs in no registry
    // entry — the registry covers stage tables only.
    const expected = [...creates.keys()]
      .filter((name) => !CHECKPOINT_TABLES.has(name) && name.endsWith("_stage"))
      .sort();
    expect(Object.keys(STAGE_TABLE_DDL).sort()).toEqual(expected);
  });

  it("matches each migration CREATE TABLE field by field", () => {
    for (const [name, columns] of creates) {
      if (CHECKPOINT_TABLES.has(name) || !name.endsWith("_stage")) continue;
      const entry = STAGE_TABLE_DDL[name];
      expect(entry, `registry is missing ${name}`).toBeDefined();
      expect(normalize(entry.create)).toBe(normalize(`CREATE TABLE ${name} (${columns})`));
    }
  });

  it("puts every recreated table in staging_space", () => {
    for (const [name, entry] of Object.entries(STAGE_TABLE_DDL)) {
      expect(entry.create, `${name} has no TABLESPACE clause`).toContain(
        `TABLESPACE ${STAGE_TABLESPACE}`,
      );
    }
  });

  it("matches each migration CREATE INDEX for a registry table", () => {
    // The flood layer indexes are the only ones whose table
    // is in the registry; the picking seq indexes belong to
    // tables migration 0030 created, not to this registry.
    const registryIndexes = Object.values(STAGE_TABLE_DDL).flatMap((entry) => entry.indexes);
    expect(registryIndexes).toHaveLength(2);
    for (const [name, statement] of indexes) {
      const table = /ON ([A-Za-z_][A-Za-z0-9_]*)/.exec(statement)?.[1];
      if (!table || !STAGE_TABLE_DDL[table]) continue;
      expect(
        registryIndexes.map((s) => normalize(s)),
        `registry is missing index ${name}`,
      ).toContain(normalize(statement));
    }
    for (const statement of registryIndexes) {
      expect([...indexes.values()].map((s) => normalize(s))).toContain(normalize(statement));
    }
  });

  it("covers every stage table the loaders name", () => {
    // Every string-literal stageTable in the loaders must be
    // in the registry, or prepare() cannot recreate it.
    const named = new Set<string>();
    for (const file of readdirSync(LOADERS_DIR).filter((f) => f.endsWith(".mjs"))) {
      const source = readFileSync(join(LOADERS_DIR, file), "utf8");
      for (const m of source.matchAll(/stageTable:\s*"([A-Za-z_][A-Za-z0-9_]*)"/g)) named.add(m[1]);
    }
    for (const name of named) {
      expect(
        STAGE_TABLE_DDL[name],
        `loader names ${name}, which is not in the registry`,
      ).toBeDefined();
    }
    // The two sold-prices constants resolve to registry tables.
    const soldPrices = readFileSync(join(LOADERS_DIR, "load-sold-prices.mjs"), "utf8");
    for (const constant of ["STAGE_TABLE", "LEGACY_STAGE_TABLE"]) {
      const value = new RegExp(`const ${constant} = "([A-Za-z_][A-Za-z0-9_]*)"`).exec(
        soldPrices,
      )?.[1];
      expect(value, `${constant} has no literal value`).toBeDefined();
      expect(STAGE_TABLE_DDL[value!]).toBeDefined();
    }
    // The picking tables are the documented exclusion: their
    // DDL lives in picking-index-filing.mjs, and
    // beginPickingStaging creates them before the resume
    // handle — so they are already self-repairing.
    for (const name of ["picking_sales_stage", "picking_epc_stage"]) {
      expect(STAGE_TABLE_DDL[name], `${name} should not be in the registry`).toBeUndefined();
    }
    const picking = readFileSync(join(LOADERS_DIR, "picking-index-filing.mjs"), "utf8");
    expect(picking).toContain("CREATE TABLE IF NOT EXISTS ${stageTable}");
  });
});

// --- ensureStageTable ---------------------------------------------------

type TableFake = {
  statements: string[];
  tables: Set<string>;
  seedTable: (name: string) => void;
  query: (sql: string, params?: unknown[]) => Promise<{ rows: { oid: number | null }[] }>;
};

function createTableFake(): TableFake {
  const tables = new Set<string>();
  const statements: string[] = [];
  return {
    statements,
    tables,
    seedTable(name: string) {
      tables.add(name);
    },
    async query(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (sql.includes("to_regclass")) {
        const name = String(params[0]).replace(/^public\./, "");
        return { rows: [{ oid: tables.has(name) ? 12345 : null }] };
      }
      const create = /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql);
      if (create) {
        tables.add(create[1]);
        return { rows: [] };
      }
      if (sql.startsWith("CREATE INDEX IF NOT EXISTS ")) return { rows: [] };
      throw new Error(`table fake: unhandled SQL: ${sql.slice(0, 100)}`);
    },
  };
}

const collect = () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  return { lines, progress: createProgressLogger({ name: "load-test", log }) };
};

describe("BUG-413 — ensureStageTable", () => {
  it("creates a missing table with the registry DDL and its index, and says so loudly", async () => {
    const fake = createTableFake();
    const { lines, progress } = collect();
    const result = await ensureStageTable(fake as never, "flood_climate_stage", progress);
    expect(result).toEqual({ created: true });
    expect(fake.tables.has("flood_climate_stage")).toBe(true);
    expect(fake.statements).toContain(STAGE_TABLE_DDL.flood_climate_stage.create);
    expect(fake.statements).toContain(
      "CREATE INDEX IF NOT EXISTS flood_climate_stage_layer_idx ON flood_climate_stage (layer_type)",
    );
    expect(
      lines.some((l) =>
        /staging table flood_climate_stage was missing — recreated it in staging_space/.test(l),
      ),
    ).toBe(true);
    // Idempotent: the second call is a no-op, not a second CREATE.
    const statementsBefore = fake.statements.length;
    expect(await ensureStageTable(fake as never, "flood_climate_stage", progress)).toEqual({
      created: false,
    });
    expect(fake.statements.length).toBe(statementsBefore + 1); // only the to_regclass check
  });

  it("leaves an existing table alone — no CREATE, no log line", async () => {
    const fake = createTableFake();
    fake.seedTable("flood_stage");
    const { lines, progress } = collect();
    expect(await ensureStageTable(fake as never, "flood_stage", progress)).toEqual({
      created: false,
    });
    expect(fake.statements.some((s) => s.startsWith("CREATE TABLE"))).toBe(false);
    expect(lines).toHaveLength(0);
  });

  it("fails loudly for a missing table with no registry entry", async () => {
    const fake = createTableFake();
    await expect(ensureStageTable(fake as never, "no_such_stage")).rejects.toThrow(
      /stage table "no_such_stage" is missing and has no registry entry/,
    );
  });

  it("leaves an existing table alone even when it has no registry entry", async () => {
    // The picking tables' DDL lives in picking-index-filing,
    // not the registry — but beginPickingStaging creates them
    // before prepare(), so ensure() must never throw for one
    // that is already there.
    const fake = createTableFake();
    fake.seedTable("picking_sales_stage");
    expect(await ensureStageTable(fake as never, "picking_sales_stage")).toEqual({
      created: false,
    });
    expect(fake.statements.some((s) => s.startsWith("CREATE TABLE"))).toBe(false);
  });
});

// --- prepare() recreates a missing stage table --------------------------

type StageRow = { layerType: string; seq: number };

function createStageFake() {
  const tables = new Set<string>(["flood_loader_checkpoint", "loader_checkpoint"]);
  const stage = new Map<string, StageRow[]>();
  const checkpoints = new Map<string, Record<string, unknown>>();
  const statements: string[] = [];
  return {
    statements,
    tables,
    stage,
    checkpoints,
    seedStage(table: string, rows: StageRow[]) {
      tables.add(table);
      stage.set(table, [...rows]);
    },
    seedCheckpoint(loader: string, row: Record<string, unknown>) {
      checkpoints.set(loader, { ...row });
    },
    async query(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (sql.includes("to_regclass")) {
        const name = String(params[0]).replace(/^public\./, "");
        return { rows: [{ oid: tables.has(name) ? 12345 : null }] };
      }
      const create = /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(sql);
      if (create) {
        tables.add(create[1]);
        if (!stage.has(create[1])) stage.set(create[1], []);
        return { rows: [] };
      }
      if (sql.startsWith("CREATE INDEX IF NOT EXISTS ")) return { rows: [] };
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      const trunc = /^TRUNCATE (\w+)/.exec(sql);
      if (trunc) {
        stage.set(trunc[1], []);
        return { rows: [] };
      }
      if (
        /FROM (flood_loader_checkpoint|loader_checkpoint) WHERE loader =/.test(sql) &&
        sql.trim().startsWith("SELECT")
      ) {
        const row = checkpoints.get(params[0] as string);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (/DELETE FROM (flood_loader_checkpoint|loader_checkpoint) WHERE loader =/.test(sql)) {
        checkpoints.delete(params[0] as string);
        return { rows: [] };
      }
      // Flood stagingCount.
      const floodCount =
        /^SELECT count\(\*\)::int AS n, coalesce\(sum\(seq\), 0\)::bigint AS s FROM (\w+) WHERE layer_type = \$1/.exec(
          sql,
        );
      if (floodCount) {
        const rows = (stage.get(floodCount[1]) ?? []).filter((r) => r.layerType === params[0]);
        return { rows: [{ n: rows.length, s: rows.reduce((a, r) => a + r.seq, 0) }] };
      }
      // Generic stagingCount.
      const genericCount =
        /^SELECT count\(\*\)::int AS n, coalesce\(sum\(seq\), 0\)::bigint AS s, coalesce\(max\(seq\), 0\)::bigint AS m FROM (\w+)(?: WHERE (\w+) = \$1)?/.exec(
          sql,
        );
      if (genericCount) {
        const rows = stage.get(genericCount[1]) ?? [];
        const s = rows.reduce((a, r) => a + r.seq, 0);
        const m = rows.reduce((a, r) => Math.max(a, r.seq), 0);
        return { rows: [{ n: rows.length, s, m }] };
      }
      // stagingHasOtherLayers (flood): rows for other layers.
      const other = /^SELECT count\(\*\)::int AS n FROM (\w+) WHERE (\w+) <> \$1/.exec(sql);
      if (other) {
        const rows = (stage.get(other[1]) ?? []).filter((r) =>
          other[2] === "layer_type" ? r.layerType !== params[0] : false,
        );
        return { rows: [{ n: rows.length }] };
      }
      throw new Error(`stage fake: unhandled SQL: ${sql.slice(0, 120)}`);
    },
  };
}

const EDITION = "2026-10-21";
const EXPECTED = 463;

function floodRows(count: number): StageRow[] {
  return Array.from({ length: count }, (_, seq) => ({ layerType: "flood_zone", seq }));
}

describe("BUG-413 — flood prepare() recreates a missing stage table", () => {
  it("creates a missing flood_stage and starts from zero instead of dying", async () => {
    const fake = createStageFake();
    const { lines, progress } = collect();
    const handle = createFloodResume(fake as never, {
      loader: "load-flood-zones",
      layerType: "flood_zone",
      stageTable: "flood_stage",
      progress,
    });
    const prepared = await handle.prepare({ edition: EDITION, expected: EXPECTED });
    expect(prepared.resumed).toBe(false);
    expect(fake.tables.has("flood_stage")).toBe(true);
    expect(fake.statements).toContain(STAGE_TABLE_DDL.flood_stage.create);
    expect(
      lines.some((l) =>
        /staging table flood_stage was missing — recreated it in staging_space/.test(l),
      ),
    ).toBe(true);
  });

  it("recreates a missing table under a stale checkpoint, then discards the checkpoint", async () => {
    // The BUG-413 shape, replayed: the checkpoint says 250
    // staged, but the table is gone, so the staged prefix
    // cannot be proved — the run starts from zero.
    const fake = createStageFake();
    fake.seedCheckpoint("load-flood-zones", {
      loader: "load-flood-zones",
      layer_type: "flood_zone",
      edition: EDITION,
      expected: EXPECTED,
      next_start_index: 250,
      read_count: 250,
      filed_count: 250,
      geoless_count: 0,
      per_label: {},
      updated_at: new Date().toISOString(),
    });
    const { lines, progress } = collect();
    const handle = createFloodResume(fake as never, {
      loader: "load-flood-zones",
      layerType: "flood_zone",
      stageTable: "flood_stage",
      progress,
    });
    const prepared = await handle.prepare({ edition: EDITION, expected: EXPECTED });
    expect(prepared.resumed).toBe(false);
    expect(fake.tables.has("flood_stage")).toBe(true);
    expect(fake.checkpoints.has("load-flood-zones")).toBe(false);
    expect(lines.some((l) => /staging table flood_stage was missing/.test(l))).toBe(true);
    expect(lines.some((l) => /discarding stale checkpoint/.test(l))).toBe(true);
  });

  it("leaves an existing table and its staged rows alone, and resumes from the checkpoint", async () => {
    const fake = createStageFake();
    fake.seedStage("flood_stage", floodRows(250));
    fake.seedCheckpoint("load-flood-zones", {
      loader: "load-flood-zones",
      layer_type: "flood_zone",
      edition: EDITION,
      expected: EXPECTED,
      next_start_index: 250,
      read_count: 250,
      filed_count: 250,
      geoless_count: 0,
      per_label: {},
      updated_at: new Date().toISOString(),
    });
    const { lines, progress } = collect();
    const handle = createFloodResume(fake as never, {
      loader: "load-flood-zones",
      layerType: "flood_zone",
      stageTable: "flood_stage",
      progress,
    });
    const prepared = await handle.prepare({ edition: EDITION, expected: EXPECTED });
    expect(prepared.resumed).toBe(true);
    expect(fake.statements.some((s) => s.startsWith("CREATE TABLE"))).toBe(false);
    expect(fake.stage.get("flood_stage")).toHaveLength(250);
    expect(lines.some((l) => /was missing/.test(l))).toBe(false);
    expect(handle.takeSeq(5)).toBe(250);
  });

  it("recreates a missing table before the --restart clear", async () => {
    const fake = createStageFake();
    const { lines, progress } = collect();
    const handle = createFloodResume(fake as never, {
      loader: "load-flood-zones",
      layerType: "flood_zone",
      stageTable: "flood_stage",
      progress,
      restart: true,
    });
    const prepared = await handle.prepare({ edition: EDITION, expected: EXPECTED });
    expect(prepared.resumed).toBe(false);
    expect(fake.tables.has("flood_stage")).toBe(true);
    expect(lines.some((l) => /staging table flood_stage was missing/.test(l))).toBe(true);
  });
});

describe("BUG-413 — generic prepare() recreates a missing stage table", () => {
  it("creates a missing health_stage and starts from zero instead of dying", async () => {
    const fake = createStageFake();
    const { lines, progress } = collect();
    const handle = createLoaderResume(fake as never, {
      loader: "load-health",
      stageTable: "health_stage",
      progress,
    });
    const prepared = await handle.prepare({ edition: "2026-01", expected: 500 });
    expect(prepared.resumed).toBe(false);
    expect(fake.tables.has("health_stage")).toBe(true);
    expect(fake.statements).toContain(STAGE_TABLE_DDL.health_stage.create);
    expect(
      lines.some((l) =>
        /staging table health_stage was missing — recreated it in staging_space/.test(l),
      ),
    ).toBe(true);
  });

  it("leaves an existing table and its staged rows alone, and resumes from the checkpoint", async () => {
    const fake = createStageFake();
    fake.seedStage(
      "health_stage",
      Array.from({ length: 100 }, (_, seq) => ({ layerType: "", seq })),
    );
    fake.seedCheckpoint("load-health", {
      loader: "load-health",
      edition: "2026-01",
      expected: 500,
      next_start_index: 100,
      read_count: 100,
      filed_count: 100,
      state: {},
      updated_at: new Date().toISOString(),
    });
    const { lines, progress } = collect();
    const handle = createLoaderResume(fake as never, {
      loader: "load-health",
      stageTable: "health_stage",
      progress,
    });
    const prepared = await handle.prepare({ edition: "2026-01", expected: 500 });
    expect(prepared.resumed).toBe(true);
    expect(fake.statements.some((s) => s.startsWith("CREATE TABLE"))).toBe(false);
    expect(fake.stage.get("health_stage")).toHaveLength(100);
    expect(lines.some((l) => /was missing/.test(l))).toBe(false);
    expect(handle.takeSeq(5)).toBe(100);
  });
});
