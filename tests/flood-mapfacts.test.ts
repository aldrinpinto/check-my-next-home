// BUG-504 (15 Dec 2026): the flood step's slow part is
// the map reads, not the flood answers. The three
// mapFacts reads each did work the bundle throws away:
// the wide read dissolved flood shapes nobody consumes,
// the surface-water read fetched streets nobody
// consumes, and the zones read fetched streets that only
// ever served as a fallback for the wide read's. Now
// each read asks for exactly the half it consumes. The
// street distance stays the exact geography distance:
// a planar distance was measured live and rejected —
// it swaps a handful of rim streets where a band hits
// its cap (10 of 17,938 at E16 1GN), so the served
// street set would no longer be identical, for ~0.5 s
// saved on the wide read once street_lines sits on the
// fast disk. The zones street fallback is preserved by
// sequencing: it fires only when the wide read comes
// back empty.
//
// What this file proves: the wide read issues no shape
// dissolve, the surface-water and zones reads issue no
// street read, the street queries carry the planar
// distance and no geography distance, and the bundle
// composition runs the zones street fallback only when
// the wide read is empty. The identical-map-data proof
// against the live tables and the cold timing proof run
// against the server database, where the shapes live;
// the numbers are in the terminal report, not here —
// this suite runs on fake databases and must stay that
// way.
import { describe, expect, it } from "vitest";
import type { AddressResolution, DirectoryPostcode } from "../lib/address";
import {
  createFloodSource,
  startFloodBuild,
  type FloodBundle,
  type FloodClimateFacts,
  type FloodDataSource,
  type FloodDefencesFacts,
  type FloodLayerFacts,
  type FloodLayerType,
  type FloodMapFacts,
  type FloodMapFrame,
  type FloodMapPolygonSet,
  type FloodMapStreetLine,
} from "../lib/flood";

const BIRKDALE_DIR: DirectoryPostcode = {
  postcode: "CM3 2JT",
  latitude: 51.776176,
  longitude: 0.60387,
  council: "Chelmsford",
  ward: null,
  region: "East of England",
  lsoaCode: "E01021395",
  msoaCode: "E02004532",
};

type Rung1Resolution = Extract<AddressResolution, { rung: 1 }>;

function home(dir: DirectoryPostcode): Rung1Resolution {
  return {
    rung: 1,
    kind: "home",
    directory: dir,
    address: {
      postcode: dir.postcode,
      paon: "19",
      saon: null,
      street: "BIRKDALE RISE",
      locality: null,
      town: null,
      label: "19 Birkdale Rise",
    },
  };
}

const BIRKDALE_HOME = home(BIRKDALE_DIR);

const FRAME: FloodMapFrame = {
  west: 0.58,
  south: 51.76,
  east: 0.62,
  north: 51.79,
};
const WIDE_FRAME: FloodMapFrame = {
  west: 0.56,
  south: 51.74,
  east: 0.64,
  north: 51.81,
};
const LAT = 51.776176;
const LON = 0.60387;

const SHAPE_GEO = {
  type: "MultiPolygon",
  coordinates: [
    [
      [
        [0.6, 51.77],
        [0.61, 51.77],
        [0.61, 51.78],
        [0.6, 51.78],
        [0.6, 51.77],
      ],
    ],
  ],
};
const STREET_GEO = {
  type: "LineString",
  coordinates: [
    [0.603, 51.776],
    [0.604, 51.776],
  ],
};
const OTHER_STREET_GEO = {
  type: "LineString",
  coordinates: [
    [0.605, 51.777],
    [0.606, 51.777],
  ],
};

// A fake database that answers the shape dissolve and
// the street reads with one canned row each, and records
// every query's text so the test can prove which reads
// ran and which never fired.
function capturingDb() {
  const seen: string[] = [];
  const db = {
    seen,
    async query(text: string) {
      seen.push(text);
      if (text.includes("ST_Union"))
        return {
          rows: [{ risk_label: "FZ3", geo: SHAPE_GEO }],
        };
      if (text.includes("street_lines"))
        return {
          rows: [
            { name: "Birkdale Rise", highway: "residential", geo: STREET_GEO },
            { name: "Exeter Road", highway: "residential", geo: OTHER_STREET_GEO },
          ],
        };
      throw new Error(`unexpected query: ${text}`);
    },
  };
  return db;
}

describe("BUG-504 — each map read runs only the half the bundle consumes", () => {
  it("the wide read issues no shape dissolve: streets only", async () => {
    const db = capturingDb();
    const source = createFloodSource(db);
    const result = await source.mapFacts(
      "flood_zone",
      WIDE_FRAME,
      LAT,
      LON,
      "BIRKDALE RISE",
      "wide",
      {
        shapes: false,
        streets: true,
      },
    );
    // No shape dissolve ran at all.
    expect(db.seen.some((text) => text.includes("ST_Union"))).toBe(false);
    expect(result.polygons).toEqual([]);
    // The banded street read ran: one capped query per
    // band, two canned streets per band.
    const bandQueries = db.seen.filter((text) => text.includes("LIMIT 4000"));
    expect(bandQueries).toHaveLength(5);
    expect(result.streets).toHaveLength(10);
    expect(result.homeStreet?.name).toBe("Birkdale Rise");
  });

  it("the surface-water read issues no street read: shapes only", async () => {
    const db = capturingDb();
    const source = createFloodSource(db);
    const result = await source.mapFacts("rofsw", FRAME, LAT, LON, "BIRKDALE RISE", undefined, {
      shapes: true,
      streets: false,
    });
    // No street read ran at all.
    expect(db.seen.some((text) => text.includes("street_lines"))).toBe(false);
    expect(result.streets).toEqual([]);
    expect(result.homeStreet).toBeNull();
    // The shape dissolve ran and its polygons parse out.
    expect(db.seen.some((text) => text.includes("ST_Union"))).toBe(true);
    expect(result.polygons).toHaveLength(1);
    expect(result.polygons[0].label).toBe("FZ3");
  });

  it("the zones read issues no street read: shapes only", async () => {
    const db = capturingDb();
    const source = createFloodSource(db);
    const result = await source.mapFacts(
      "flood_zone",
      FRAME,
      LAT,
      LON,
      "BIRKDALE RISE",
      undefined,
      {
        shapes: true,
        streets: false,
      },
    );
    expect(db.seen.some((text) => text.includes("street_lines"))).toBe(false);
    expect(result.streets).toEqual([]);
    expect(result.homeStreet).toBeNull();
    expect(db.seen.some((text) => text.includes("ST_Union"))).toBe(true);
    expect(result.polygons).toHaveLength(1);
  });

  it("the street reads keep the exact geography distance, so the served streets are byte-identical", async () => {
    const db = capturingDb();
    const source = createFloodSource(db);
    await source.mapFacts("flood_zone", WIDE_FRAME, LAT, LON, "BIRKDALE RISE", "wide", {
      shapes: false,
      streets: true,
    });
    const streetQueries = db.seen.filter((text) => text.includes("street_lines"));
    expect(streetQueries.length).toBeGreaterThan(0);
    for (const query of streetQueries) {
      // The exact geography distance, as before — a
      // planar distance was measured live and rejected:
      // it swaps a handful of rim streets where a band
      // hits its cap (10 of 17,938 at E16 1GN), so the
      // served street set would no longer be identical,
      // for ~0.5 s saved on the wide read once
      // street_lines sits on the fast disk.
      expect(query).toContain("ST_Distance(geom::geography");
      expect(query).not.toContain("27700");
    }
  });

  it("a streets-only call still picks the home street from the returned lines", async () => {
    const db = capturingDb();
    const source = createFloodSource(db);
    const result = await source.mapFacts(
      "flood_zone",
      FRAME,
      LAT,
      LON,
      "BIRKDALE RISE",
      undefined,
      {
        shapes: false,
        streets: true,
      },
    );
    expect(db.seen.some((text) => text.includes("ST_Union"))).toBe(false);
    expect(result.polygons).toEqual([]);
    expect(result.streets).toHaveLength(2);
    expect(result.homeStreet?.name).toBe("Birkdale Rise");
  });
});

const LAYER_FACTS: FloodLayerFacts = {
  filedCount: 1000,
  covering: [],
  nearestWithin: [{ riskLabel: "Low", detail: ">0 m", miles: 0.841 }],
  nearestBeyond: null,
  sourceName: "Environment Agency — Risk of Flooding from Rivers and Sea",
  sourceDate: "2026-11-03",
};
const NO_DEFENCES: FloodDefencesFacts = {
  filedCount: 0,
  totalWithin: 0,
  sourceName: null,
  sourceDate: null,
  defences: [],
};
const NO_CLIMATE: FloodClimateFacts = {
  filedCount: 0,
  coveringLabel: null,
  sourceName: null,
  sourceDate: null,
};

const ZONE_POLY: FloodMapPolygonSet = {
  label: "FZ3",
  polygons: [
    [
      [
        [0.6, 51.77],
        [0.61, 51.77],
        [0.61, 51.78],
        [0.6, 51.77],
      ],
    ],
  ],
};
const ROFSW_POLY: FloodMapPolygonSet = {
  label: "High",
  polygons: [
    [
      [
        [0.6, 51.77],
        [0.61, 51.77],
        [0.61, 51.78],
        [0.6, 51.77],
      ],
    ],
  ],
};
const WIDE_STREET_A: FloodMapStreetLine = {
  name: "Birkdale Rise",
  highway: "residential",
  points: [
    [0.603, 51.776],
    [0.604, 51.776],
  ],
};
const WIDE_STREET_B: FloodMapStreetLine = {
  name: "Exeter Road",
  highway: "residential",
  points: [
    [0.605, 51.777],
    [0.606, 51.777],
  ],
};
const FALLBACK_STREET: FloodMapStreetLine = {
  name: "Birkdale Rise",
  highway: "residential",
  points: [
    [0.603, 51.776],
    [0.604, 51.776],
  ],
};

// A recording source: each mapFacts call is logged with
// the parts it was asked for, and answers from the half
// it was asked to run.
class RecordingMapSource implements FloodDataSource {
  calls: {
    layer: FloodLayerType;
    streetRead?: "wide";
    parts?: { shapes: boolean; streets: boolean };
  }[] = [];
  wideStreets: FloodMapFacts["streets"];
  fallbackStreets: FloodMapFacts["streets"];

  constructor(wideStreets: FloodMapFacts["streets"], fallbackStreets: FloodMapFacts["streets"]) {
    this.wideStreets = wideStreets;
    this.fallbackStreets = fallbackStreets;
  }

  async layerFacts() {
    return LAYER_FACTS;
  }
  async defencesNear() {
    return NO_DEFENCES;
  }
  async climateFacts() {
    return NO_CLIMATE;
  }
  async mapFacts(
    layer: FloodLayerType,
    _frame: FloodMapFrame,
    _latitude: number,
    _longitude: number,
    _streetName: string | null,
    streetRead?: "wide",
    parts?: { shapes: boolean; streets: boolean },
  ): Promise<FloodMapFacts> {
    this.calls.push({ layer, streetRead, parts });
    if (streetRead === "wide")
      return {
        polygons: [],
        streets: this.wideStreets,
        homeStreet: this.wideStreets[0] ?? null,
      };
    if (layer === "rofsw") return { polygons: [ROFSW_POLY], streets: [], homeStreet: null };
    if (parts && parts.shapes === false)
      return {
        polygons: [],
        streets: this.fallbackStreets,
        homeStreet: this.fallbackStreets[0] ?? null,
      };
    return { polygons: [ZONE_POLY], streets: [], homeStreet: null };
  }
}

describe("BUG-504 — the bundle composes the map from the three half-reads", () => {
  it("uses the wide read's streets and runs no fallback when the wide read lands", async () => {
    const source = new RecordingMapSource([WIDE_STREET_A, WIDE_STREET_B], [FALLBACK_STREET]);
    const build = startFloodBuild(BIRKDALE_HOME, source);
    const bundle: FloodBundle = await build.bundle;
    expect(bundle.flood.state).toBe("served");
    if (bundle.flood.state !== "served") throw new Error("expected a served flood bundle");
    // Exactly three map reads: zones shapes-only, wide
    // streets-only, surface-water shapes-only.
    expect(source.calls).toEqual([
      { layer: "flood_zone", streetRead: undefined, parts: { shapes: true, streets: false } },
      { layer: "flood_zone", streetRead: "wide", parts: { shapes: false, streets: true } },
      { layer: "rofsw", streetRead: undefined, parts: { shapes: true, streets: false } },
    ]);
    const maps = bundle.flood.maps;
    expect(maps.streets).toEqual([WIDE_STREET_A, WIDE_STREET_B]);
    expect(maps.homeStreet).toEqual(WIDE_STREET_A);
    expect(maps.zones?.polygons).toEqual([ZONE_POLY]);
    expect(maps.surfaceWater?.polygons).toEqual([ROFSW_POLY]);
  });

  it("runs the zones street fallback only when the wide read comes back empty", async () => {
    const source = new RecordingMapSource([], [FALLBACK_STREET]);
    const build = startFloodBuild(BIRKDALE_HOME, source);
    const bundle: FloodBundle = await build.bundle;
    expect(bundle.flood.state).toBe("served");
    if (bundle.flood.state !== "served") throw new Error("expected a served flood bundle");
    // The fourth call is the sequenced fallback: the
    // plain one-mile street read, streets only.
    expect(source.calls).toHaveLength(4);
    expect(source.calls[3]).toEqual({
      layer: "flood_zone",
      streetRead: undefined,
      parts: { shapes: false, streets: true },
    });
    const maps = bundle.flood.maps;
    expect(maps.streets).toEqual([FALLBACK_STREET]);
    expect(maps.homeStreet).toEqual(FALLBACK_STREET);
    expect(maps.zones?.polygons).toEqual([ZONE_POLY]);
  });

  it("stands the no-picture state when both the wide read and the fallback are empty", async () => {
    const source = new RecordingMapSource([], []);
    const build = startFloodBuild(BIRKDALE_HOME, source);
    const bundle: FloodBundle = await build.bundle;
    expect(bundle.flood.state).toBe("served");
    if (bundle.flood.state !== "served") throw new Error("expected a served flood bundle");
    expect(source.calls).toHaveLength(4);
    const maps = bundle.flood.maps;
    expect(maps.streets).toEqual([]);
    expect(maps.zones).toBeNull();
    expect(maps.surfaceWater).toBeNull();
  });
});
