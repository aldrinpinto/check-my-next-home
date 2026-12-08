import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// BUG-413 follow-up — every filer staging CREATE lands in staging_space.
//
// BUG-413 (3 Dec 2026) taught prepare() to recreate a missing
// staging table from the registry (loaders/stage-tables.mjs),
// in TABLESPACE staging_space. But every generic loader ALSO
// CREATEs its own stage table in its filer — and the filer's
// CREATE runs BEFORE prepare() (beginFiling, then
// createLoaderResume, then prepare() -> ensureStageTable), so
// a missing stage table was recreated by the filer first, on
// pg_default (the main disk), and the registry backstop never
// got a chance. This file pins the clause on all 44 filer
// CREATEs, so a recreated stage table always lands on the
// additional disk. The exclusions are pinned too, so nobody
// "fixes" them by mistake.
//
// This is a static scan of the loader sources — no database —
// in the same style as tests/stage-tables.test.ts, which pins
// the registry the same way.

const LOADERS_DIR = join(process.cwd(), "loaders");

// The ${} variables that resolve to a stage-table name.
const STAGE_VARS = new Set(["${STAGE_TABLE}", "${LEGACY_STAGE_TABLE}", "${stageTable}"]);

function isStageCreate(name: string): boolean {
  return name.endsWith("_stage") || STAGE_VARS.has(name);
}

// Find the index of the paren matching the "(" at openIdx,
// skipping single-quoted string literals (with '' escapes),
// so a paren inside a CHECK or a regex never closes the list.
function findCloseParen(sql: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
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
    if (c === "(") depth += 1;
    if (c === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error("unbalanced parens in staging CREATE");
}

type FilerCreate = { file: string; line: number; name: string; tablespace: boolean };

function scanFilerCreates(): FilerCreate[] {
  const out: FilerCreate[] = [];
  for (const file of readdirSync(LOADERS_DIR)
    .filter((f) => f.endsWith(".mjs") && f !== "stage-tables.mjs")
    .sort()) {
    const source = readFileSync(join(LOADERS_DIR, file), "utf8");
    const re = /CREATE TABLE IF NOT EXISTS\s+(\$\{[A-Za-z_]+\}|[A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      const name = m[1];
      if (!isStageCreate(name)) continue;
      const openIdx = m.index + m[0].length - 1; // the "("
      const closeIdx = findCloseParen(source, openIdx);
      const after = source.slice(closeIdx + 1, closeIdx + 1 + 40);
      out.push({
        file,
        line: source.slice(0, m.index).split("\n").length,
        name,
        tablespace: /^\s*TABLESPACE\s+staging_space\b/.test(after),
      });
    }
  }
  return out;
}

describe("BUG-413 follow-up — every filer staging CREATE lands in staging_space", () => {
  it("puts TABLESPACE staging_space on all 44 filer staging CREATEs", () => {
    const creates = scanFilerCreates();
    // Pinned count: 44 CREATEs in 37 files. If a loader is
    // added or removed, update this number deliberately —
    // a silent change to the set must not slip past.
    expect(creates).toHaveLength(44);
    for (const create of creates) {
      expect(
        create.tablespace,
        `${create.file}:${create.line} — ${create.name} has no TABLESPACE staging_space clause`,
      ).toBe(true);
    }
  });

  it("covers the LIKE-created stages and the ${} variables too", () => {
    const creates = scanFilerCreates();
    const names = new Set(creates.map((c) => c.name));
    // The LIKE creates copy a live table's columns, not its
    // tablespace — they need the clause spelled out.
    for (const name of ["council_tax_charges_stage", "schools_stage", "outcomes_stage"]) {
      expect(names.has(name), `no filer CREATE found for ${name}`).toBe(true);
    }
    // The ${} variables resolve to registry stage tables.
    for (const variable of STAGE_VARS) {
      expect(names.has(variable), `no filer CREATE found for ${variable}`).toBe(true);
    }
    // The picking stages are the documented registry
    // exclusion — their DDL lives in picking-index-filing
    // and beginPickingStaging creates them before the
    // resume handle — so their CREATE must carry the
    // clause here, in the filer.
    const picking = creates.find((c) => c.file === "picking-index-filing.mjs");
    expect(picking, "no filer CREATE found in picking-index-filing.mjs").toBeDefined();
    expect(picking!.tablespace).toBe(true);
  });

  it("leaves the deliberate exclusions alone — no TABLESPACE clause on them", () => {
    // The picking extracts are live-serving tables on
    // pg_default, not staging (picking-index-filing.mjs
    // says so on the DDL itself) — they must NOT move.
    const picking = readFileSync(join(LOADERS_DIR, "picking-index-filing.mjs"), "utf8");
    for (const table of ["picking_sales_extract", "picking_epc_extract"]) {
      const create = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\)`).exec(
        picking,
      )?.[0];
      expect(create, `no CREATE found for ${table}`).toBeDefined();
      expect(create).not.toContain("TABLESPACE");
    }
    // census_stage is a TEMP table, created per run and
    // dropped with the session — it never accumulates on
    // any disk, so it carries no tablespace clause.
    const census = readFileSync(join(LOADERS_DIR, "load-census.mjs"), "utf8");
    const temp = /CREATE TEMP TABLE census_stage \([\s\S]*?\)/.exec(census)?.[0];
    expect(temp, "no CREATE TEMP TABLE found for census_stage").toBeDefined();
    expect(temp).not.toContain("TABLESPACE");
  });
});
