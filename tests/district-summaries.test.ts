import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CREATE_DISTRICT_SUMMARIES_SQL,
  REFRESH_DISTRICT_SUMMARIES_SQL,
  refreshDistrictSummaries,
  refreshDistrictSummariesBestEffort,
} from "../loaders/district-summaries.mjs";

// The district summaries (BUG-177, performance stack
// proposal 1): the refresh is pure SQL over the filed
// registers, so these tests pin its contract against a
// recording client — the statements it issues and the
// counts it reports — not the aggregation math, which
// the SQL itself carries. The read side's behaviour over
// the filed rows is pinned in tests/place-choice.test.ts.

class RecordingDb {
  queries: string[] = [];
  throwOnRefresh = false;

  async query(text: string) {
    this.queries.push(text);
    if (this.throwOnRefresh && text.includes("INSERT INTO district_summaries"))
      throw new Error("the database is unreachable");
    if (text.includes("INSERT INTO district_summaries"))
      return { rows: [{ upserted: 3, removed: 1 }] };
    return { rows: [] };
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));

describe("refreshDistrictSummaries (BUG-177)", () => {
  it("creates the table, upserts every filed outward and deletes the stale ones", async () => {
    const db = new RecordingDb();
    const logs: string[] = [];
    const result = await refreshDistrictSummaries(db, { log: (message) => logs.push(message) });
    expect(result).toEqual({ upserted: 3, removed: 1 });
    expect(db.queries).toHaveLength(2);
    expect(db.queries[0]).toContain("CREATE TABLE IF NOT EXISTS district_summaries");
    const refresh = db.queries[1];
    // Both registers feed it: localities, towns and
    // counties from price_paid, towns topped up from
    // picking_index.
    expect(refresh).toContain("FROM price_paid");
    expect(refresh).toContain("FROM picking_index");
    expect(refresh).toContain("ON CONFLICT (outward) DO UPDATE");
    expect(refresh).toContain("DELETE FROM district_summaries");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("3 districts filed, 1 districts");
  });

  it("the best-effort hook logs a failure and never throws", async () => {
    const db = new RecordingDb();
    db.throwOnRefresh = true;
    const logs: string[] = [];
    const result = await refreshDistrictSummariesBestEffort(db, {
      log: (message) => logs.push(message),
    });
    expect(result).toEqual({ upserted: 0, removed: 0, failed: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("district summaries refresh failed");
    expect(logs[0]).toContain("falls back to the live register");
  });

  it("the migration carries the same table the loader creates", () => {
    const migration = readFileSync(
      path.join(here, "..", "db", "migrations", "0050_district_summaries.sql"),
      "utf8",
    );
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS district_summaries");
    for (const column of [
      "localities JSONB",
      "towns JSONB",
      "counties JSONB",
      "example_postcode TEXT",
    ])
      expect(migration).toContain(column);
    // The loader's CREATE is the migration's CREATE
    // (whitespace and line comments aside) — a database
    // the migration has not reached gets the same table.
    const normalise = (sql: string) =>
      sql
        .replace(/--[^\n]*/g, "")
        .replace(/\s+/g, " ")
        .trim();
    expect(normalise(migration)).toContain(normalise(CREATE_DISTRICT_SUMMARIES_SQL));
  });

  it("BUG-456: the filed example postcode is one the directory holds — a sales-only postcode never files", async () => {
    const db = new RecordingDb();
    await refreshDistrictSummaries(db, { log: () => {} });
    const refresh = db.queries[1];
    expect(refresh).toContain(
      "EXISTS (SELECT 1 FROM postcode_cache pc WHERE pc.postcode = price_paid.postcode)",
    );
  });

  it("the refresh statement is one statement — the delete sees the upsert's rows", () => {
    // A multi-statement refresh could delete districts
    // the upsert just filed if the two ran apart; the
    // data-modifying CTE keeps them in one statement.
    expect(REFRESH_DISTRICT_SUMMARIES_SQL.trim().split(";").filter(Boolean)).toHaveLength(1);
    expect(REFRESH_DISTRICT_SUMMARIES_SQL).toContain("RETURNING outward");
  });
});
