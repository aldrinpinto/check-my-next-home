// London planning-applications loader — the filing
// path against a fake database: fixture mode stages the
// 100 golden rows, swaps them into place and verifies
// the counts; a killed run resumes from its checkpoint
// instead of re-staging. The live API is never touched
// here (postSearchPage's retry is pinned in
// tests/planning-london-classify.test.ts's sibling
// suite by construction — the fetch itself is exercised
// by the live proof after deploy).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createLoaderResume } from "../loaders/loader-resume.mjs";
import {
  PLANNING_LONDON_COLUMNS,
  filePlanningLondon,
  fixturePages,
  main,
  prepareBuildTable,
} from "../loaders/load-planning-london.mjs";
import { BOROUGH_LINKS } from "../loaders/planning-london-classify.mjs";

// BUG-495: the CLI entry point's database, stubbed so
// the failure-reporting path can be driven without a
// live Postgres. The stub fails the build table's
// CREATE the way a database without national_space
// does — the exact failure CI #494 hit.
vi.mock("pg", () => {
  class FailingClient {
    async connect() {}
    async end() {}
    async query(sql: string) {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.startsWith("SELECT loader, edition, expected")) return { rows: [] };
      if (s.startsWith("SELECT 1 FROM pg_tablespace")) return { rows: [] };
      if (s.startsWith("DROP TABLE")) return { rows: [] };
      if (s.startsWith("CREATE TABLE"))
        throw new Error('tablespace "national_space" does not exist');
      return { rows: [] };
    }
  }
  return { default: { Client: FailingClient } };
});

const here = join(fileURLToPath(import.meta.url), "..");
const fixtureDir = join(here, "fixtures", "planning-london");
const fixture = JSON.parse(readFileSync(join(fixtureDir, "fixture.json"), "utf8"));
const goldenRows = JSON.parse(readFileSync(join(fixtureDir, "applications.json"), "utf8"));
const LIVE = "planning_london_applications";
const BUILD = "planning_london_applications_build";
const RETIRED = "planning_london_applications_retired";

// The fake database: named tables of row objects, plus
// the checkpoint store and an index registry. It
// answers exactly the statements the loader and the
// resume/retain/disk-gate helpers issue, and throws on
// anything else — so a statement-shape change fails
// here, not in CI's database job.
type FakePlanningRow = {
  [key: string]: unknown;
  seq?: number;
  reference?: string;
  category?: string;
  uprn?: string;
  site_key?: string;
  is_s106?: boolean;
  centroid?: { lon: unknown; lat: unknown };
  raw?: Record<string, unknown>;
};

type FakeCheckpoint = {
  loader: string;
  edition: string;
  expected: number;
  next_start_index: number;
  read_count: number;
  filed_count: number;
  state: unknown;
  updated_at: string;
};

class FakePlanningDb {
  tables = new Map<string, FakePlanningRow[]>();
  indexes = new Map<string, string | undefined>();
  checkpoints = new Map<string, FakeCheckpoint>();
  // BUG-497: the retained_tables registry, as the
  // migration leaves it — edition is a date column.
  retained: Record<string, unknown>[] = [];
  queries: string[] = [];
  // BUG-495: whether national_space exists — false by
  // default (the checks database's shape), true for the
  // live server's shape. prepareBuildTable's tablespace
  // lookup answers from this flag.
  nationalSpaceExists = false;

  table(name: string): FakePlanningRow[] {
    return this.tables.get(name) ?? [];
  }

  async query(
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }> {
    this.queries.push(sql);
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT to_regclass")) {
      const name = (params[0] as string).replace("public.", "");
      return { rows: [{ oid: this.tables.has(name) ? "12345" : null }] };
    }
    if (s.startsWith("SELECT 1 FROM pg_tablespace")) {
      return { rows: this.nationalSpaceExists ? [{ "?column?": 1 }] : [] };
    }
    if (s.startsWith("SELECT loader, edition, expected")) {
      const cp = this.checkpoints.get(params[0] as string);
      return { rows: cp ? [{ ...cp }] : [] };
    }
    if (s.startsWith("INSERT INTO loader_checkpoint")) {
      this.checkpoints.set(params[0] as string, {
        loader: params[0] as string,
        edition: params[1] as string,
        expected: params[2] as number,
        next_start_index: params[3] as number,
        read_count: params[4] as number,
        filed_count: params[5] as number,
        state: JSON.parse(params[6] as string),
        updated_at: new Date().toISOString(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("DELETE FROM loader_checkpoint")) {
      this.checkpoints.delete(params[0] as string);
      return { rows: [], rowCount: 1 };
    }
    // BUG-497: the retain helper's registry. The
    // edition column is a date (migration 0054), so
    // the INSERT enforces it the way Postgres does —
    // a DD/MM/YYYY edition fails here, not in CI's
    // database job.
    if (s.includes("FROM retained_tables") && s.includes("status = 'held'")) {
      const live = params[0] as string | undefined;
      return {
        rows: this.retained.filter((r) => !live || r.live_table === live),
      };
    }
    if (s.startsWith("INSERT INTO retained_tables")) {
      // The registry's edition column is a date: only
      // an ISO date (or null) files — anything else is
      // the live failure, verbatim.
      const edition = params[5] as string | null;
      const iso = typeof edition === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(edition) : null;
      const realDate =
        iso !== null && !Number.isNaN(Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`));
      if (edition !== null && !realDate) {
        throw new Error(`date/time field value out of range: "${edition}"`);
      }
      this.retained.push({
        live_table: params[0],
        retained_name: params[1],
        kind: params[2],
        key_column: params[3],
        key_values: params[4],
        edition: params[5],
        reason: params[6],
        landed: false,
        status: "held",
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE retained_tables SET landed = true")) {
      const row = this.retained.find((r) => r.retained_name === params[0] && r.status === "held");
      if (row) {
        row.landed = true;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("SELECT pg_total_relation_size")) {
      return { rows: [{ n: 0 }] };
    }
    if (s.includes("FROM pg_class c LEFT JOIN pg_tablespace")) {
      return { rows: [{ tablespace: "pg_default", location: null }] };
    }
    if (s.includes(`FROM planning_london_borough_links`)) {
      return {
        rows: Object.entries(BOROUGH_LINKS).map(([borough, register_search_url]) => ({
          borough,
          register_search_url,
        })),
      };
    }
    if (s.includes("coalesce(sum(seq)")) {
      const rows = this.table(BUILD);
      const seqs = rows.map((r) => r.seq as number);
      return {
        rows: [{ n: rows.length, s: seqs.reduce((a, b) => a + b, 0), m: Math.max(0, ...seqs) }],
      };
    }
    if (s.startsWith("TRUNCATE ")) {
      const name = s.split(" ")[1];
      // Real Postgres errors on a missing table; the
      // loader must never TRUNCATE one it renamed away.
      if (!this.tables.has(name)) throw new Error(`relation "${name}" does not exist`);
      this.tables.set(name, []);
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("DROP TABLE IF EXISTS")) {
      this.tables.delete(s.split(" ")[3]);
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("DROP TABLE ")) {
      this.tables.delete(s.split(" ")[2]);
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("CREATE TABLE")) {
      const name = s.match(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/)![1];
      if (!this.tables.has(name)) this.tables.set(name, []);
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("CREATE INDEX") || s.startsWith("CREATE UNIQUE INDEX")) {
      const m = s.match(/CREATE (?:UNIQUE )?INDEX (\w+) ON (\w+)/)!;
      this.indexes.set(m[1], m[2]);
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith(`INSERT INTO ${BUILD}`)) {
      const perRow = PLANNING_LONDON_COLUMNS.length + 1;
      const count = params.length / perRow;
      const rows = this.table(BUILD);
      for (let i = 0; i < count; i++) {
        const base = i * perRow;
        const row: FakePlanningRow = {};
        PLANNING_LONDON_COLUMNS.forEach((col, ci) => {
          const pi = ci < PLANNING_LONDON_COLUMNS.indexOf("centroid") ? ci : ci + 1;
          if (col === "centroid") {
            row.centroid = { lon: params[base + ci], lat: params[base + ci + 1] };
          } else if (col === "raw") {
            row.raw = JSON.parse(params[base + pi] as string);
          } else {
            row[col] = params[base + pi];
          }
        });
        rows.push(row);
      }
      return { rows: [], rowCount: count };
    }
    if (s.startsWith("ALTER TABLE") && s.includes("RENAME TO")) {
      const m = s.match(/ALTER TABLE (\w+) RENAME TO (\w+)/)!;
      this.tables.set(m[2], this.tables.get(m[1]) ?? []);
      this.tables.delete(m[1]);
      return { rows: [], rowCount: 0 };
    }
    if (s.startsWith("ALTER INDEX") && s.includes("RENAME TO")) {
      const m = s.match(/ALTER INDEX (\w+) RENAME TO (\w+)/)!;
      this.indexes.set(m[2], this.indexes.get(m[1]));
      this.indexes.delete(m[1]);
      return { rows: [], rowCount: 0 };
    }
    if (
      s.startsWith("SELECT count(*)::int AS n FROM") ||
      s.startsWith("SELECT count(*)::bigint AS n FROM")
    ) {
      const name = s.match(/FROM (\w+)/)![1];
      return { rows: [{ n: this.table(name).length }] };
    }
    if (s.includes("GROUP BY category")) {
      const name = s.match(/FROM (\w+)/)![1];
      const counts = new Map<string, number>();
      for (const row of this.table(name))
        counts.set(row.category as string, (counts.get(row.category as string) ?? 0) + 1);
      return { rows: [...counts.entries()].map(([category, n]) => ({ category, n })) };
    }
    if (s.startsWith("DELETE FROM") && s.includes("seq >=")) {
      const rows = this.table(BUILD).filter((r) => (r.seq as number) < (params[0] as number));
      const deleted = this.table(BUILD).length - rows.length;
      this.tables.set(BUILD, rows);
      return { rows: [], rowCount: deleted };
    }
    if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] };
    throw new Error(`FakePlanningDb: unexpected query: ${sql.slice(0, 140)}`);
  }
}

function resumeFor(db: FakePlanningDb) {
  return createLoaderResume(db, {
    loader: "load-planning-london",
    stageTable: BUILD,
    liveTable: LIVE,
    progress: null,
    // The disk gate measures a fake database: pin the
    // figures so the gate judges the shape, not the
    // sandbox's real disks.
    diskGate: { stagedBytes: 1000, freeBytes: 100 * 1024 ** 3 },
  });
}

beforeEach(() => {
  process.env.CMNH_NO_RETAIN = "1";
});

afterEach(() => {
  delete process.env.CMNH_NO_RETAIN;
});

describe("load-planning-london — fixture filing", () => {
  it("stages the 100 golden rows, swaps them live and verifies the counts", async () => {
    const db = new FakePlanningDb();
    // The live table starts empty, as the migration leaves it.
    db.tables.set(LIVE, []);
    await prepareBuildTable(db, "13/12/2023");
    const result = await filePlanningLondon({
      client: db,
      pageSource: (startAfter: number | null) => fixturePages(goldenRows, { startAfter }),
      total: goldenRows.length,
      edition: "13/12/2023",
      fixtureExpected: fixture.expected,
      resume: resumeFor(db),
    });
    expect(result.filed).toBe(100);
    expect(result.tallies.byCategory).toEqual({
      proposal: 44,
      conditions: 40,
      amendments: 6,
      telecoms: 4,
      existing_use: 4,
      s106: 2,
    });
    expect(result.tallies.dropped).toEqual({});
    expect(result.logLine).toContain("100 applications filed");
    expect(result.logLine).toContain("44 proposals");
    // The live table holds the filed rows; the build
    // table is gone (renamed) and the retired copy
    // dropped; the checkpoint is cleared.
    expect(db.table(LIVE).length).toBe(100);
    expect(db.tables.has(BUILD)).toBe(false);
    expect(db.tables.has(RETIRED)).toBe(false);
    expect(db.checkpoints.size).toBe(0);
    // The served indexes rode the swap with their live names.
    expect([...db.indexes.keys()].sort()).toEqual([
      "planning_london_applications_borough_date_idx",
      "planning_london_applications_borough_reference_key",
      "planning_london_applications_centroid_idx",
      "planning_london_applications_uprn_idx",
    ]);
    // A filed row carries its derived fields: the UPRN
    // as filed (already 12 digits here), the site key,
    // the borough link, the raw record for presentation
    // changes.
    const row = db.table(LIVE).find((r) => r.reference === "26/01147/HH")!;
    expect(row.uprn).toBe("000046007808");
    expect(row.site_key).toBe("000046007808");
    expect(row.register_search_url).toBe(
      "https://pa.newham.gov.uk/online-applications/search.do?action=simple&searchType=Application",
    );
    expect(row.raw?.lpa_app_no).toBe("26/01147/HH");
    expect(row.decision_norm).toBe("Approved");
    // A short UPRN is padded to 12 digits on filing.
    const short = db.table(LIVE).find((r) => r.reference === "26/00653/CLP")!;
    expect(short.uprn).toBe("000046068169");
    expect(short.site_key).toBe("000046068169");
    // The S106 deed is filed as a tag source, not a list item.
    const s106 = db.table(LIVE).filter((r) => r.category === "s106");
    expect(s106).toHaveLength(2);
    expect(s106.every((r) => r.is_s106)).toBe(true);
  });

  it("verify-only checks the golden counts and files nothing", async () => {
    const db = new FakePlanningDb();
    db.tables.set(LIVE, []);
    const result = await filePlanningLondon({
      client: db,
      pageSource: (startAfter: number | null) => fixturePages(goldenRows, { startAfter }),
      total: goldenRows.length,
      edition: "13/12/2023",
      verifyOnly: true,
      fixtureExpected: fixture.expected,
      resume: resumeFor(db),
    });
    expect(result.filed).toBe(100);
    expect(db.tables.has(BUILD)).toBe(false);
    expect(db.tables.has(LIVE)).toBe(true);
    expect(db.table(LIVE)).toHaveLength(0);
  });

  it("a run killed mid-pull resumes from its checkpoint without re-staging", async () => {
    const db = new FakePlanningDb();
    db.tables.set(LIVE, []);
    await prepareBuildTable(db, "13/12/2023");
    const resume = resumeFor(db);
    // Stage the first 60 rows by hand (as a killed run
    // left them), with a checkpoint at read 60 / filed 60.
    const first = goldenRows.slice(0, 60);
    const links = new Map(Object.entries(BOROUGH_LINKS));
    const { transformRecord, emptyTallies } = await import("../loaders/load-planning-london.mjs");
    const tallies = emptyTallies();
    const staged = first
      .map((source: Record<string, unknown>) => transformRecord(source, links, tallies))
      .filter(Boolean);
    const { stageRows } = await import("../loaders/load-planning-london.mjs");
    await stageRows(db, staged, 0, new Date().toISOString());
    await resume.checkpoint({
      edition: "13/12/2023",
      expected: 100,
      nextStartIndex: 60,
      read: 60,
      filed: 60,
      // A real killed run leaves the tallies it had
      // counted in the checkpoint's state; the resumed
      // run re-seeds from them.
      state: { searchAfter: 60, tallies },
    });
    // The resumed run stages only the remaining 40.
    const result = await filePlanningLondon({
      client: db,
      pageSource: (startAfter: number | null) => fixturePages(goldenRows, { startAfter }),
      total: goldenRows.length,
      edition: "13/12/2023",
      fixtureExpected: fixture.expected,
      resume: resumeFor(db),
    });
    expect(result.filed).toBe(100);
    expect(result.total).toBe(100);
    expect(db.table(LIVE).length).toBe(100);
    const seqs = db
      .table(LIVE)
      .map((r) => r.seq as number)
      .sort((a, b) => a - b);
    expect(seqs[0]).toBe(0);
    expect(seqs[99]).toBe(99);
    expect(new Set(seqs).size).toBe(100);
  });

  it("a refused proposal keeps its decision; the refusal note counts proposals only", async () => {
    const db = new FakePlanningDb();
    db.tables.set(LIVE, []);
    await prepareBuildTable(db, "13/12/2023");
    await filePlanningLondon({
      client: db,
      pageSource: (startAfter: number | null) => fixturePages(goldenRows, { startAfter }),
      total: goldenRows.length,
      edition: "13/12/2023",
      fixtureExpected: fixture.expected,
      resume: resumeFor(db),
    });
    const refusedProposals = db
      .table(LIVE)
      .filter((r) => r.category === "proposal" && r.decision_norm === "Refused");
    expect(refusedProposals).toHaveLength(7);
    // The one refused condition discharge is filed, but
    // it is not a refused proposal.
    expect(
      db.table(LIVE).filter((r) => r.category === "conditions" && r.decision_norm === "Refused"),
    ).toHaveLength(1);
  });
});

describe("load-planning-london — build table tablespace (BUG-495)", () => {
  it("omits the TABLESPACE clause where national_space is absent (the checks database)", async () => {
    const db = new FakePlanningDb();
    db.tables.set(LIVE, []);
    await prepareBuildTable(db, "13/12/2023");
    const create = db.queries.find((q) => q.startsWith(`CREATE TABLE ${BUILD}`));
    expect(create).toBeDefined();
    expect(create).not.toContain("TABLESPACE");
  });

  it("keeps TABLESPACE national_space where the tablespace exists (the live server)", async () => {
    const db = new FakePlanningDb();
    db.nationalSpaceExists = true;
    db.tables.set(LIVE, []);
    await prepareBuildTable(db, "13/12/2023");
    const create = db.queries.find((q) => q.startsWith(`CREATE TABLE ${BUILD}`));
    expect(create).toBeDefined();
    expect(create).toContain("TABLESPACE national_space");
  });
});

describe("load-planning-london — failure reporting (BUG-495)", () => {
  it("reports the underlying error when the build table cannot be created, not 'total is not defined'", async () => {
    // main() reads its arguments and DATABASE_URL from
    // the process; pin both for this call and restore
    // them after, so no other test sees the switch.
    const argv = process.argv;
    process.argv = ["node", "load-planning-london.mjs", "--file", fixtureDir];
    process.env.DATABASE_URL = "postgresql://mock:mock@localhost:1/mock";
    try {
      // Before the fix this rejected with
      // "total is not defined": the catch read a `total`
      // declared inside the try, masking the tablespace
      // error the CREATE TABLE actually threw.
      await expect(main()).rejects.toThrow('tablespace "national_space" does not exist');
    } finally {
      process.argv = argv;
      delete process.env.DATABASE_URL;
    }
  });
});

describe("load-planning-london — retain registry edition (BUG-497)", () => {
  it("files the retain registry's edition as a real date, not the DD/MM/YYYY window start", async () => {
    // The file-level beforeEach sets CMNH_NO_RETAIN=1
    // for every other test — this one runs the retain
    // for real, as the live load does. The registry's
    // edition column is a date (migration 0054); the
    // loader's DD/MM/YYYY window start cannot be cast
    // to one, so the first live load failed at the
    // retain step with: date/time field value out of
    // range: "14/12/2023".
    delete process.env.CMNH_NO_RETAIN;
    const db = new FakePlanningDb();
    try {
      db.tables.set(LIVE, []);
      await prepareBuildTable(db, "14/12/2023");
      const result = await filePlanningLondon({
        client: db,
        pageSource: (startAfter: number | null) => fixturePages(goldenRows, { startAfter }),
        total: goldenRows.length,
        edition: "14/12/2023",
        fixtureExpected: fixture.expected,
        resume: resumeFor(db),
      });
      expect(result.filed).toBe(100);
      // One registry row for this filing: the window
      // start as a real date, and the swap marked it
      // landed.
      expect(db.retained).toHaveLength(1);
      expect(db.retained[0].live_table).toBe(LIVE);
      expect(db.retained[0].edition).toBe("2023-12-14");
      expect(db.retained[0].landed).toBe(true);
      // The checkpoint edition is untouched — the live
      // run's resume still matches its "14/12/2023"
      // checkpoint, so no re-fetch is needed.
      expect(result.logLine).toContain("window from 14/12/2023");
    } finally {
      process.env.CMNH_NO_RETAIN = "1";
    }
  });
});
