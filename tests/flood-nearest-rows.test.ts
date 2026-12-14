// BUG-503 half 2 (14 Dec 2026): the nearest-per-label
// read now fetches only the nearest shapes per label
// (KNN, ORDER BY geom <-> point, per-label cap) instead
// of measuring the rough distance on every shape inside
// the 2-mile circle. The pool-wide rough CTE is gone:
// per label, the LATERAL KNN scan returns at most
// NEAREST_KNN_PER_LABEL shapes in distance order, the
// 100 m band and the DISTINCT ON winner are exactly as
// before (L12), so the served rows are identical — only
// the work shrinks. The labels the scans run over are
// the ones whose shapes' boxes overlap the search
// square (geom && ST_Expand) — a superset of the
// circle, never the whole layer; a label that only
// appears in the square's corners has its winner
// beyond the radius and is dropped, so the rows are
// unchanged. The box test reads index boxes only and
// never fetches a geometry: the old label discovery
// (ST_DWithin) fetched every circle shape's geometry
// just to learn its label (~3.4 s cold for one layer).
//
// What this file proves: the query's shape — the KNN
// order, the per-label cap, the circle-scoped labels,
// the 100 m band, the exact geography distance confined
// to the outer select, the within-2mi prefilter untouched
// — and that the served rows still parse out of it
// unchanged. The identical-results proof against the
// live tables (old query vs new query, golden postcodes
// plus the profile's three) and the timing proof run
// against the server database, where the shapes live;
// the numbers are in the terminal report, not here — this
// suite runs on fake databases and must stay that way.
import { describe, expect, it } from "vitest";
import { createFloodSource, NEAREST_KNN_PER_LABEL } from "../lib/flood";

// The filed source name is local to the flood tests
// (lib/flood.ts does not export it); the value is the
// filed one, as in tests/flood.test.ts.
const ROFSW_SOURCE = "Environment Agency — Risk of Flooding from Surface Water";

describe("BUG-503 half 2 — the nearest read fetches only the nearest shapes per label", () => {
  it("scans KNN per label, bands at 100 m, and measures geography only on the band", async () => {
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
    // No pool-wide rough CTE any more: the rough
    // distance is measured only on the KNN-fetched
    // shapes, never on every shape inside the radius.
    expect(query).not.toContain("WITH rough AS");
    // KNN per label: one distance-ordered scan per
    // risk label, capped — the index walks straight
    // to the nearest shapes instead of reading the
    // whole circle.
    expect(query).toContain("JOIN LATERAL");
    expect(query).toContain("ORDER BY geom <-> ST_SetSRID(ST_MakePoint($2, $3), 4326)");
    expect(query).toContain(`LIMIT ${NEAREST_KNN_PER_LABEL}`);
    // The labels the scans run over are the ones
    // whose shapes' boxes overlap the search square
    // — never the whole layer (a whole-layer DISTINCT
    // costs ~2 s cold) — and the box test never
    // fetches a geometry, unlike ST_DWithin.
    expect(query).toContain("SELECT DISTINCT risk_label FROM flood_layers");
    expect(query).toContain("geom && ST_Expand(ST_SetSRID(ST_MakePoint($2, $3), 4326), $4)");
    const labelsBlock = query.slice(query.indexOf("WITH labels AS"), query.indexOf("knn AS"));
    expect(labelsBlock).not.toContain("ST_DWithin");
    // The rough measure is still the planar distance
    // on the Ordnance Survey grid — no geography
    // distance is computed inside the pool. (The
    // geometry is qualified f.geom: the knn CTE reads
    // the LATERAL's rows, not the table directly.)
    expect(query).toContain("ST_Transform(f.geom, 27700)");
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

  it("caps the per-label KNN scan well above any measured band", () => {
    // Measured live 14 Dec 2026 (band probe, 5 points x
    // 3 layers: CM3, E16, ME5, GU16, CA9): the largest
    // 100 m band held 5 shapes; L12's "in practice
    // about 3–12" bounds the same. The cap sits 6x above
    // the largest band ever measured, so the band the
    // winner is picked from is never truncated — while
    // the scan still fetches at most a handful of wide
    // geometries per label instead of the whole circle.
    expect(NEAREST_KNN_PER_LABEL).toBeGreaterThanOrEqual(32);
  });
});
