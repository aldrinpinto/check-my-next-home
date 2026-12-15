import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Guards the shelves (plan steps M3.3 / M3.5): the migration files are
// named and numbered properly, and migration 0001 switches PostGIS on
// and creates every table on the Technical Plan's Section 2 list.
// The live proof against a real database runs in CI (db/prove.mjs).

const migrationsDir = join(process.cwd(), "db", "migrations");
const files = readdirSync(migrationsDir)
  .filter((file) => file.endsWith(".sql"))
  .sort();

const EXPECTED_TABLES = [
  "postcode_cache",
  "price_paid",
  "reports",
  "licence_keys",
  "schools",
  "ofsted_outcomes",
  "nurseries",
  "health_points",
  "cqc_ratings",
  "greenspace_points",
  "osm_points",
  "transport_stops",
  "air_grid",
  "noise_summary",
  "flood_layers",
  "planning_layers",
  "listed_buildings",
  "neighbourhood_stats",
  "ev_points",
  "council_tax_rates",
];

describe("database migrations", () => {
  it("uses NNNN_snake_case.sql names with unique numbers, in order", () => {
    const versions = files.map((file) => {
      const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file);
      expect(match, `bad migration file name: ${file}`).not.toBeNull();
      return Number.parseInt(match![1], 10);
    });
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
  });

  it("migration 0045 gives price_paid its postcode pattern index (BUG-194)", () => {
    // The register was the one table of the suggest
    // path's three still missing its text_pattern_ops
    // index (0035 gave the other two theirs), so every
    // postcode-fragment keystroke seq-scanned all
    // 10 GB of it. The migration is that one index,
    // in the house form — a plain CREATE INDEX inside
    // the runner's transaction, as 0035 wrote its two.
    const file = files.find((candidate) => candidate.startsWith("0045_"));
    expect(file).toBeDefined();
    const sql = readFileSync(join(migrationsDir, file!), "utf8");
    expect(sql).toContain("CREATE INDEX price_paid_postcode_prefix_idx");
    expect(sql).toContain("ON price_paid (postcode text_pattern_ops)");
  });

  it("migration 0055 gives the district reads their covering indexes (BUG-489)", () => {
    // The tablespace move put the search tables on the
    // slow additional disk with a cold cache, and a cold
    // district read fetched ~6,000 scattered heap pages
    // per table — 75 s against the suggest's 3 s timeout.
    // Each covering index carries every column the
    // district read selects or filters on, so the read is
    // answered index-only from a few hundred contiguous
    // index pages. The migration is the two indexes, in
    // the house form — plain CREATE INDEX inside the
    // runner's transaction, as 0035 and 0045 wrote
    // theirs. postcode_cache needs none (2.9 ms).
    const file = files.find((candidate) => candidate.startsWith("0055_"));
    expect(file).toBeDefined();
    const sql = readFileSync(join(migrationsDir, file!), "utf8");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS picking_index_covering_idx");
    expect(sql).toContain("ON picking_index (postcode text_pattern_ops, street, paon, saon, town)");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS price_paid_covering_idx");
    expect(sql).toContain(
      "ON price_paid (postcode text_pattern_ops, street, paon, saon, locality, town)",
    );
    // The covering index alone was not enough for
    // price_paid: the planner's LIKE-prefix estimate was
    // 10x low, so it kept the narrow prefix index. The
    // 10x statistics sample fixes the estimate (CM3:
    // 26,422 estimated against 31,270 real) and the
    // planner picks the covering index.
    expect(sql).toContain("ALTER TABLE price_paid ALTER COLUMN postcode SET STATISTICS 1000");
    expect(sql).toContain("ALTER TABLE picking_index ALTER COLUMN postcode SET STATISTICS 1000");
  });

  it("migration 0056 gives the street-pair reads their expression indexes (BUG-491)", () => {
    // A bare street-name search still took 4-7 s cold
    // after the covering-index fix: the Properties
    // pairs read ran as 15 OR arms, each a BitmapOr
    // over the narrow prefix indexes plus a Bitmap
    // Heap Scan — ~860 scattered heap pages — because
    // the street match is a computed expression and
    // OR arms force bitmap heap scans. Each expression
    // index keys (postcode, street-norm) and carries
    // every column the pairs read selects or filters
    // on, so the restructured join read is answered
    // index-only. The expression is byte-identical to
    // STREET_NORM_SQL in lib/server/suggestions.ts,
    // so the planner matches it.
    const file = files.find((candidate) => candidate.startsWith("0056_"));
    expect(file).toBeDefined();
    const sql = readFileSync(join(migrationsDir, file!), "utf8");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS picking_index_pairs_idx");
    expect(sql).toContain(
      "ON picking_index (postcode, (btrim(regexp_replace(regexp_replace(upper(street), '[^A-Z0-9]+', ' ', 'g'), ' +', ' ', 'g')))) INCLUDE (street, paon, saon, town)",
    );
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS price_paid_pairs_idx");
    expect(sql).toContain(
      "ON price_paid (postcode, (btrim(regexp_replace(regexp_replace(upper(street), '[^A-Z0-9]+', ' ', 'g'), ' +', ' ', 'g')))) INCLUDE (street, paon, saon, locality, town)",
    );
  });

  it("migration 0059 gives the company-ownership counts their dataset index (BUG-505)", () => {
    // The area bundle's company-ownership guard counts
    // and the facts GROUP BY all count company_titles
    // per dataset, and the only index keyed on dataset
    // was the 186 MB primary key (dataset, title_number)
    // — each count scanned ~2.8M pkey pages (ccod
    // 1,234 ms, GROUP BY 1,024 ms, live 15 Dec 2026).
    // The small dataset-only index (30 MB) answers the
    // same counts index-only from ~4k pages (ccod
    // 288 ms, GROUP BY 393 ms). The live table already
    // carries it (built CONCURRENTLY, no lock); this
    // migration is the durable record for a fresh
    // database, IF NOT EXISTS so it is a no-op where
    // the index already exists.
    const file = files.find((candidate) => candidate.startsWith("0059_"));
    expect(file).toBeDefined();
    const sql = readFileSync(join(migrationsDir, file!), "utf8");
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS company_titles_dataset_idx");
    expect(sql).toContain("ON company_titles (dataset)");
  });

  it("migration 0001 enables PostGIS and creates all 20 shelves", () => {
    const first = files.find((file) => file.startsWith("0001_"));
    expect(first).toBeDefined();
    const sql = readFileSync(join(migrationsDir, first!), "utf8");
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS postgis");
    for (const table of EXPECTED_TABLES) {
      expect(sql, `missing table: ${table}`).toContain(`CREATE TABLE ${table} (`);
    }
  });
});
