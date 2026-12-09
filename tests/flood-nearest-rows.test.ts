// L12 (founder ruling, 9 Dec 2026): the nearest-per-label
// read measures the exact geography distance on a handful
// of shapes, never on the whole pool inside the radius.
// The rough distance is the cheap planar distance on the
// Ordnance Survey grid (EPSG:27700); per risk label, every
// shape within 100 m of that label's closest rough distance
// passes through, and the exact distance is measured only
// on those. The winner per label is picked exactly as
// before (DISTINCT ON risk_label, smallest exact distance),
// so the served rows are identical — only the work
// shrinks.
//
// What this file proves: the query's shape — the grid
// rough measure, the 100 m band, the exact geography
// distance confined to the outer select, the within-2mi
// prefilter untouched — and that the served rows still
// parse out of it unchanged. The identical-results proof
// against the live tables (old query vs new query, golden
// postcodes plus the profile's three) and the timing proof
// run against the server database, where the shapes live;
// the numbers are in the terminal report, not here — this
// suite runs on fake databases and must stay that way.
import { describe, expect, it } from "vitest";
import { createFloodSource } from "../lib/flood";

// The filed source name is local to the flood tests
// (lib/flood.ts does not export it); the value is the
// filed one, as in tests/flood.test.ts.
const ROFSW_SOURCE = "Environment Agency — Risk of Flooding from Surface Water";

describe("L12 — the nearest read measures exact distance on a handful", () => {
  it("prefilters on the grid, bands at 100 m, and measures geography only on the band", async () => {
    const seen: string[] = [];
    const db = {
      async query(text: string) {
        seen.push(text);
        if (text.includes("LIMIT 1"))
          return { rows: [{ source_name: ROFSW_SOURCE, source_date: "2026-11-10" }] };
        if (text.includes("count(*)")) return { rows: [{ n: 405438 }] };
        if (text.includes("ST_Covers")) return { rows: [] };
        if (text.includes("DISTINCT ON")) {
          return {
            rows: [
              { risk_label: "Low", detail: ">0 m", miles: 0.841 },
              { risk_label: "High", detail: ">0 m", miles: 0.845 },
            ],
          };
        }
        throw new Error(`unexpected query: ${text}`);
      },
    };
    const dbSource = createFloodSource(db);
    const result = await dbSource.layerFacts("rofsw", 51.776176, 0.60387);
    expect(result.nearestWithin).toEqual([
      { riskLabel: "Low", detail: ">0 m", miles: 0.841 },
      { riskLabel: "High", detail: ">0 m", miles: 0.845 },
    ]);

    const nearest = seen.find((text) => text.includes("DISTINCT ON"));
    expect(nearest).toBeDefined();
    const query = nearest as string;
    // The rough measure is the planar distance on the
    // Ordnance Survey grid — no geography distance is
    // computed inside the pool.
    expect(query).toContain("ST_Transform(geom, 27700)");
    expect(query).toContain("ST_Transform(ST_SetSRID(ST_MakePoint($2, $3), 4326), 27700)");
    // The 100 m band per label: only shapes within 100 m
    // of their label's closest rough distance pass.
    expect(query).toContain("MIN(rough_m) AS min_rough");
    expect(query).toContain("rough_m <= m.min_rough + 100");
    // The exact geography distance is measured only in
    // the outer select — once in the SELECT list, once
    // in the ORDER BY — never on the pool.
    const geographyUses = query.split("ST_Distance(geom::geography").length - 1;
    expect(geographyUses).toBe(2);
    expect(query.indexOf("min_rough + 100")).toBeLessThan(
      query.indexOf("ST_Distance(geom::geography"),
    );
    // The within-2mi prefilter is exactly as it was.
    expect(query).toContain("ST_DWithin(geom, ST_SetSRID(ST_MakePoint($2, $3), 4326), $4)");
    // One nearest row per risk band, as before.
    expect(query).toContain("SELECT DISTINCT ON (risk_label)");
  });
});
