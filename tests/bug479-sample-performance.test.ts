import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { floodMapFrame, type FloodBundle, type FloodMaps } from "../lib/flood";
import {
  buildFloodMapModels,
  buildReportView,
  SIMPLIFY_TOLERANCE_PX,
  simplifyProjectedPoints,
  thinProjectedPoints,
  thinProjectedRing,
} from "../lib/report";
import { floodServed, input } from "./fixtures/report-inputs";

// BUG-479 — the sample report's baked body was ~6 MB,
// 99.4% of it inline SVG path data: the filed flood
// polygons and street lines carry thousands of vertices
// the drawn picture cannot show. The simplification
// pass (lib/report.ts's simplifyProjectedPoints) drops
// every point whose removal moves the drawn line by at
// most half a pixel — invisible at the map's scale —
// and keeps every real corner, so the picture is
// unchanged to the eye and the path data shrinks by an
// order of magnitude on the filed networks' straight
// runs. What is pinned here:
//   (1) the simplifier's own contract (straight runs
//       collapse, real corners stay, first/last stay,
//       deterministic, and no dropped point ever sat
//       further than the tolerance from the drawn line);
//   (2) the flood-map model shrinks on dense filed
//       geometry — polygons and streets — while the
//       drawn points stay within the tolerance of the
//       filed ring;
//   (3) the Section 5 map's street ground shrinks the
//       same way in the built report.

type ServedFlood = Extract<FloodBundle, { kind: "flood" }>["flood"];
type Point = { x: number; y: number };

const MAP_HOME = { lat: 51.776176, lon: 0.60387 };
const MAP_FRAME = floodMapFrame(MAP_HOME.lat, MAP_HOME.lon);

// Deterministic jitter — the same dense geometry on
// every run, so the shrink ratios below are stable.
function jittered(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648 - 0.5;
  };
}

// A dense ring in [lon, lat] around the home: a circle
// with small radial jitter (the filed shape's own
// wobble) and a sharp corner every 400th vertex (a
// real corner the simplifier must keep). 2,400 vertices
// — the order of a filed flood polygon clipped to the
// frame.
function denseRing(vertexCount = 2400): [number, number][] {
  const rand = jittered(479);
  const ring: [number, number][] = [];
  const radius = 0.008;
  for (let i = 0; i < vertexCount; i++) {
    const angle = (i / vertexCount) * Math.PI * 2;
    const corner = i % 400 === 0 ? 0.002 : 0;
    const r = radius + corner + rand() * 0.000016;
    ring.push([MAP_HOME.lon + Math.cos(angle) * r, MAP_HOME.lat + Math.sin(angle) * r]);
  }
  ring.push(ring[0]);
  return ring;
}

// Dense street lines: near-straight diagonals with the
// filed network's own small wobble.
function denseStreets(count = 40, pointsPerLine = 80): FloodMaps["streets"] {
  const rand = jittered(480);
  const streets: FloodMaps["streets"] = [];
  for (let s = 0; s < count; s++) {
    const lon0 = MAP_HOME.lon - 0.012 + (s % 8) * 0.003;
    const lat0 = MAP_HOME.lat - 0.012 + Math.floor(s / 8) * 0.005;
    const points: [number, number][] = [];
    for (let i = 0; i < pointsPerLine; i++) {
      const t = i / (pointsPerLine - 1);
      points.push([lon0 + t * 0.02 + rand() * 0.000004, lat0 + t * 0.012 + rand() * 0.000004]);
    }
    streets.push({ name: `Street ${s}`, highway: "residential", points });
  }
  return streets;
}

function denseMaps(): FloodMaps {
  const streets = denseStreets();
  return {
    frame: MAP_FRAME,
    streets,
    homeStreet: {
      name: "Street 0",
      highway: "residential",
      points: streets[0].points,
    },
    streetRead: "banded",
    zones: {
      polygons: [{ label: "FZ3", polygons: [[denseRing()]] }],
    },
    surfaceWater: {
      polygons: [{ label: "High", polygons: [[denseRing()]] }],
    },
  };
}

function denseServed(): Extract<FloodBundle, { kind: "flood" }> {
  const bundle = structuredClone(floodServed) as Extract<FloodBundle, { kind: "flood" }>;
  bundle.flood.maps = denseMaps();
  bundle.flood.layers = bundle.flood.layers.map((layer) =>
    layer.layer === "flood_zone"
      ? {
          ...layer,
          pointState: "inside" as const,
          covering: { label: "FZ3", displayLabel: "Flood Zone 3", definition: "", detail: null },
        }
      : layer,
  );
  return bundle;
}

// The flood model's own projection (lib/report.ts's
// buildFloodMapModels), replicated so the test can
// measure the filed ring against the drawn one.
function projectRing(ring: [number, number][]): Point[] {
  const centreLon = (MAP_FRAME.west + MAP_FRAME.east) / 2;
  const centreLat = (MAP_FRAME.south + MAP_FRAME.north) / 2;
  const milesPerDegLon = 69.0 * Math.cos((centreLat * Math.PI) / 180);
  const pxPerMile = 560 / 2;
  const round1 = (n: number) => {
    const rounded = Math.round(n * 10) / 10;
    return rounded === 0 ? 0 : rounded;
  };
  return ring.map(([lon, lat]) => ({
    x: round1(380 + (lon - centreLon) * milesPerDegLon * pxPerMile),
    y: round1(280 - (lat - centreLat) * 69.0 * pxPerMile),
  }));
}

function pathPoints(d: string): Point[] {
  return [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((match) => ({
    x: Number(match[1]),
    y: Number(match[2]),
  }));
}

function pathOf(points: Point[]): string {
  return points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
}

// The shortest distance from a point to a polyline
// (segments between consecutive points, plus the
// closing edge for a ring).
function distanceToPolyline(p: Point, line: Point[], closed: boolean): number {
  let best = Infinity;
  const segments = line.length - 1 + (closed ? 1 : 0);
  for (let i = 0; i < segments; i++) {
    const a = line[i];
    const b = line[(i + 1) % line.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const t =
      lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
    const cx = a.x + t * dx;
    const cy = a.y + t * dy;
    best = Math.min(best, Math.hypot(p.x - cx, p.y - cy));
  }
  return best;
}

describe("BUG-479 — simplifyProjectedPoints: the contract", () => {
  it("collapses a straight run to its ends", () => {
    const line = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 30, y: 0 },
      { x: 40, y: 0 },
    ];
    expect(simplifyProjectedPoints(line)).toEqual([
      { x: 0, y: 0 },
      { x: 40, y: 0 },
    ]);
  });

  it("collapses a near-straight run whose wobble stays inside the tolerance", () => {
    const line = [
      { x: 0, y: 0 },
      { x: 10, y: 0.4 },
      { x: 20, y: -0.3 },
      { x: 30, y: 0.2 },
      { x: 40, y: 0 },
    ];
    expect(simplifyProjectedPoints(line)).toEqual([
      { x: 0, y: 0 },
      { x: 40, y: 0 },
    ]);
  });

  it("keeps a real corner — a point further than the tolerance off the line", () => {
    const line = [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 30 },
      { x: 40, y: 30 },
    ];
    expect(simplifyProjectedPoints(line)).toEqual(line);
  });

  it("keeps a square ring's four corners and nothing else", () => {
    const ring = thinProjectedRing([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
      { x: 0, y: 0 },
    ]);
    expect(simplifyProjectedPoints(ring)).toEqual([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ]);
  });

  it("leaves two-point lines and short lines untouched", () => {
    expect(
      simplifyProjectedPoints([
        { x: 0, y: 0 },
        { x: 100, y: 50 },
      ]),
    ).toEqual([
      { x: 0, y: 0 },
      { x: 100, y: 50 },
    ]);
    expect(simplifyProjectedPoints([{ x: 5, y: 5 }])).toEqual([{ x: 5, y: 5 }]);
    expect(simplifyProjectedPoints([])).toEqual([]);
  });

  it("is deterministic: the same points always draw the same picture", () => {
    const line = denseRing(200).flatMap(([lon, lat]) => ({ x: lon * 1000, y: lat * 1000 }));
    expect(simplifyProjectedPoints(line)).toEqual(simplifyProjectedPoints(line));
  });

  it("no dropped point ever sat further than the tolerance from the drawn line", () => {
    const projected = projectRing(denseRing());
    const thinned = thinProjectedRing(projected);
    const simplified = simplifyProjectedPoints(thinned);
    expect(simplified.length).toBeLessThan(thinned.length);
    for (const point of thinned) {
      expect(distanceToPolyline(point, simplified, true)).toBeLessThanOrEqual(
        SIMPLIFY_TOLERANCE_PX + 1e-9,
      );
    }
  });
});

describe("BUG-479 — the flood-map model shrinks on dense filed geometry", () => {
  it("a 2,400-vertex ring draws with a fraction of the points, inside the tolerance", () => {
    const served = denseServed().flood;
    const { zones } = buildFloodMapModels(served);
    if (!zones) throw new Error("expected a zones picture");
    const shade = zones.shades[0];
    const drawn = pathPoints(shade.d);
    // The ring as the old code drew it: thinned only.
    const ring = denseMaps().zones!.polygons[0].polygons[0][0];
    const thinned = thinProjectedRing(projectRing(ring));
    const oldD = `${pathOf(thinned)} Z`;
    expect(thinned.length).toBeGreaterThan(2000);
    // The drawn ring keeps its corners and a small
    // fraction of its vertices — and the path data
    // shrinks with it.
    expect(drawn.length).toBeLessThan(thinned.length * 0.3);
    expect(shade.d.length).toBeLessThan(oldD.length * 0.3);
    // Every filed vertex sits within the tolerance of
    // the drawn ring, closing edge included.
    for (const point of thinned) {
      expect(distanceToPolyline(point, drawn, true)).toBeLessThanOrEqual(
        SIMPLIFY_TOLERANCE_PX + 1e-9,
      );
    }
    // The sharp corners survive: the ring's six pushed
    // vertices are all in the drawn set.
    expect(drawn.length).toBeGreaterThanOrEqual(6);
  });

  it("dense street lines collapse to a few points each", () => {
    const served = denseServed().flood;
    const { zones } = buildFloodMapModels(served);
    if (!zones) throw new Error("expected a zones picture");
    const oldTotal = denseMaps()
      .streets.map((street) =>
        pathOf(thinProjectedPoints(projectRing(street.points).map((p) => ({ x: p.x, y: p.y })))),
      )
      .join(" ").length;
    const newTotal = zones.streets.map((street) => street.d).join(" ").length;
    expect(newTotal).toBeLessThan(oldTotal * 0.3);
    expect(zones.streets).toHaveLength(denseMaps().streets.length);
  });
});

describe("BUG-479 — the built report's Section 5 street ground shrinks", () => {
  it("the Section 5 map's street path data collapses on dense filed streets", () => {
    const fixture = input();
    const view = buildReportView({ ...fixture, flood: denseServed() });
    const s5 = view.sections.find((s) => s.number === 5)!;
    const mapBlock = s5.blocks.find((b) => b.type === "map");
    if (!mapBlock || mapBlock.type !== "map") throw new Error("expected the Section 5 map");
    const map = mapBlock.map;
    if (!map.streets) throw new Error("expected the street ground");
    const newTotal = map.streets.map((street) => street.d).join(" ").length;
    expect(map.streets.length).toBeGreaterThan(0);
    // 40 dense lines of 80 points each: the old ground
    // runs to tens of kilobytes of coordinate pairs; the
    // simplified ground stays a small fraction of it.
    expect(newTotal).toBeLessThan(8000);
    for (const street of map.streets) {
      // The Section 5 ground carries "x,y" pairs, not
      // M/L path commands — every line still draws from
      // at least its two ends.
      const points = street.d
        .split(" ")
        .filter((pair) => pair.length > 0)
        .map((pair) => pair.split(",").map(Number));
      expect(points.length).toBeGreaterThanOrEqual(2);
      for (const [x, y] of points) {
        expect(Number.isFinite(x)).toBe(true);
        expect(Number.isFinite(y)).toBe(true);
      }
    }
  });
});

// BUG-479 — the loading skeleton and the streaming
// page (fixes 6, 8, 10). What is pinned here:
//   (1) the skeleton carries the real SAMPLE banner
//       verbatim and names the wait, in the report's
//       own dress — and carries NONE of the live page's
//       locators, headings or landmarks, so no guard
//       can mistake the placeholder for the page;
//   (2) the route's loading boundary renders that
//       skeleton inside the page's own column;
//   (3) the page streams the body behind Suspense and
//       never fetches it client-side (M12.11: the body
//       stays in the served HTML);
//   (4) the repeat-visit cache header (BUG-219) still
//       stands on the route.
describe("BUG-479 — the loading skeleton", () => {
  it("carries the real SAMPLE banner verbatim and names the wait", async () => {
    const { default: SampleReportSkeleton } = await import("../components/SampleReportSkeleton");
    const { SAMPLE_BANNER_LINE } = await import("../components/SampleReportDocument");
    const html = renderToStaticMarkup(createElement(SampleReportSkeleton));
    expect(html).toContain("SAMPLE");
    expect(html).toContain(SAMPLE_BANNER_LINE);
    expect(html).toContain("Loading the sample report");
    // The report's own shapes, in outline: masthead,
    // meta grid, tiles, a chart block.
    expect(html).toContain("sample-loading__mast");
    expect(html).toContain("sample-loading__tiles");
    expect(html).toContain("sample-loading__chart");
  });

  it("carries none of the live page's locators, headings or landmarks", async () => {
    const { default: SampleReportSkeleton } = await import("../components/SampleReportSkeleton");
    const html = renderToStaticMarkup(createElement(SampleReportSkeleton));
    expect(html).not.toContain("rpt-section");
    expect(html).not.toContain("rpt-doc");
    expect(html).not.toContain("watermark");
    expect(html).not.toContain("<h1");
    expect(html).not.toContain("<h2");
    expect(html).not.toContain("<section");
    expect(html).not.toContain("data-row");
    expect(html).not.toContain("aria-label");
  });

  it("the route's loading boundary renders the skeleton in the page's own column", async () => {
    const { default: SampleReportLoading } = await import("../app/sample-report/loading");
    const html = renderToStaticMarkup(createElement(SampleReportLoading));
    expect(html).toContain('class="site-pages"');
    expect(html).toContain('class="site-pages__inner"');
    expect(html).toContain("sample-loading__doc");
    expect(html).toContain("Loading the sample report");
  });
});

describe("BUG-479 — the page streams behind Suspense", () => {
  it("the page awaits nothing itself; the body resolves in a Suspense slot, never by fetch", () => {
    const page = readFileSync(join(process.cwd(), "app/sample-report/page.tsx"), "utf8");
    expect(page).toContain("<Suspense");
    expect(page).toContain("SampleReportBodySlot");
    expect(page).toContain("fallback={<SampleReportSkeleton />}");
    // The old shape — the page awaiting the 6 MB body
    // before returning any markup — is gone: the page
    // function itself awaits nothing.
    const pageFn = page.slice(page.indexOf("export default function SampleReportPage()"));
    expect(pageFn).not.toContain("await");
    // And the body is never fetched client-side: the
    // served HTML keeps carrying the report (M12.11).
    expect(page).not.toContain("fetch(");
    expect(page).not.toContain("useEffect");
  });

  it("the repeat-visit cache header still stands on the route", () => {
    const config = readFileSync(join(process.cwd(), "next.config.ts"), "utf8");
    expect(config).toContain('source: "/sample-report"');
    expect(config).toContain("Cache-Control");
    expect(config).toContain("max-age=3600");
  });
});
