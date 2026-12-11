import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CREATE_FILED_COUNTIES_SQL,
  REFRESH_FILED_COUNTIES_SQL,
  refreshFiledCounties,
  refreshFiledCountiesBestEffort,
} from "../loaders/filed-counties.mjs";

// The filed counties (BUG-480): the refresh is pure
// SQL over the filed register, so these tests pin its
// contract against a recording client — the statements
// it issues and the counts it reports — not the
// aggregation math, which the SQL itself carries. The
// read side's behaviour over the filed rows is pinned
// in tests/bug477-478-search.test.ts (the suggest path
// never issues the register scan) and
// tests/place-choice.test.ts (the comma-county rewrite
// and the settlement filter over the filed set).

class RecordingDb {
  queries: string[] = [];
  throwOnRefresh = false;

  async query(text: string) {
    this.queries.push(text);
    if (this.throwOnRefresh && text.includes("INSERT INTO filed_counties"))
      throw new Error("the database is unreachable");
    if (text.includes("INSERT INTO filed_counties"))
      return { rows: [{ upserted: 132, removed: 0 }] };
    return { rows: [] };
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));

describe("refreshFiledCounties (BUG-480)", () => {
  it("creates the table, upserts every filed county and deletes the stale ones", async () => {
    const db = new RecordingDb();
    const logs: string[] = [];
    const result = await refreshFiledCounties(db, { log: (message) => logs.push(message) });
    expect(result).toEqual({ upserted: 132, removed: 0 });
    expect(db.queries).toHaveLength(2);
    expect(db.queries[0]).toContain("CREATE TABLE IF NOT EXISTS filed_counties");
    const refresh = db.queries[1];
    // The register is the only source: the DISTINCT
    // county set, filed once — the read side never
    // scans the register again.
    expect(refresh).toContain("FROM price_paid");
    expect(refresh).toContain("SELECT DISTINCT county FROM price_paid WHERE county IS NOT NULL");
    expect(refresh).toContain("ON CONFLICT (county) DO UPDATE");
    expect(refresh).toContain("DELETE FROM filed_counties");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("132 counties filed, 0 counties");
  });

  it("the best-effort hook logs a failure and never throws", async () => {
    const db = new RecordingDb();
    db.throwOnRefresh = true;
    const logs: string[] = [];
    const result = await refreshFiledCountiesBestEffort(db, {
      log: (message) => logs.push(message),
    });
    expect(result).toEqual({ upserted: 0, removed: 0, failed: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("filed counties refresh failed");
    expect(logs[0]).toContain("keeps the last filed set");
  });

  it("the migration carries the same table the loader creates", () => {
    const migration = readFileSync(
      path.join(here, "..", "db", "migrations", "0052_filed_counties.sql"),
      "utf8",
    );
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS filed_counties");
    for (const column of ["county TEXT", "updated_at TIMESTAMPTZ"])
      expect(migration).toContain(column);
    // The loader's CREATE is the migration's CREATE
    // (whitespace and line comments aside) — a database
    // the migration has not reached gets the same table.
    const normalise = (sql: string) =>
      sql
        .replace(/--[^\n]*/g, "")
        .replace(/\s+/g, " ")
        .trim();
    expect(normalise(migration)).toContain(normalise(CREATE_FILED_COUNTIES_SQL));
    // And the migration backfills the set from the
    // register, so the table is populated from the
    // moment it exists — the read side never meets an
    // empty table on a migrated database.
    expect(migration).toContain("SELECT DISTINCT county FROM price_paid WHERE county IS NOT NULL");
  });

  it("the refresh statement is one statement — the delete sees the upsert's rows", () => {
    // A multi-statement refresh could delete counties
    // the upsert just filed if the two ran apart; the
    // data-modifying CTE keeps them in one statement.
    expect(REFRESH_FILED_COUNTIES_SQL.trim().split(";").filter(Boolean)).toHaveLength(1);
    expect(REFRESH_FILED_COUNTIES_SQL).toContain("RETURNING county");
  });
});
