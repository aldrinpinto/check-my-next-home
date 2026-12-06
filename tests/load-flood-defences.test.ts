import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import proj4 from "proj4";
import { createProgressLogger } from "../loaders/progress.mjs";
import {
  BAND_HIGH,
  BAND_LOW,
  CONDITION_VOCABULARY,
  MAINTAINER_VOCABULARY,
  OPERATOR_VOCABULARY,
  SNAPSHOT,
  SUB_TYPE_VOCABULARY,
  checkGoldens,
  featureToRow,
  homeStats,
  isBngCrs,
  pageSizeFromEnv,
  parseInspectionDate,
  processRows,
  readFixture,
  readLive,
  readStartDate,
  wktToBngLines,
} from "../loaders/load-flood-defences.mjs";

// Recorded flood defences loader (plan step M6.27, decisions
// D49 and D54), reworked at the BUG-418 build (6 Dec 2026)
// from the dead GeoPackage download onto the Environment
// Agency's OGC API Features service. Tested against the
// subset fixture in tests/fixtures/flood-defences — every
// feature within 2.5 miles of the three golden homes, cut
// verbatim from the live service on 6 Dec 2026 (141,448
// features nationally), so the within-2-miles sets the
// goldens lock are complete.

const FIXTURE_DIR = join(process.cwd(), "tests/fixtures/flood-defences");

const BNG_CRS = { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::27700" } };

// The house BNG definition, for placing fake features near
// a golden home (the loader's own definition, copied).
const BNG_DEF =
  "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 " +
  "+ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs";
proj4.defs("EPSG:27700", BNG_DEF);
const [BIRK_E, BIRK_N] = proj4("EPSG:4326", "EPSG:27700", [0.60387, 51.776176]);

// The fixture's raw rows (featureToRow over every part), the
// shape the golden checks and the batch transform consume.
async function fixtureRawRows() {
  const rows: unknown[] = [];
  for (const n of [1, 2, 3, 4]) {
    const body = JSON.parse(
      await readFile(join(FIXTURE_DIR, `flood-defences-${n}.geojson`), "utf8"),
    );
    for (const feature of body.features) rows.push(featureToRow(feature));
  }
  return rows;
}

// A minimal valid service feature: one short line segment,
// every field in-vocabulary.
function defenceFeature(partial: Record<string, unknown> = {}) {
  const i = defenceFeature.count++;
  return {
    type: "Feature",
    properties: {
      asset_id: String(1000 + i),
      asset_name: "Not Available",
      asset_sub_type: "Wall",
      protection_type: "Fluvial",
      asset_maintainer: "Environment Agency",
      asset_operator: "Environment Agency",
      current_condition: "3",
      design_sop: 100,
      design_sop_dqf: "Good",
      current_sop: null,
      water_course_name: "River Test",
      last_inspection_date: "13/05/2026",
    },
    geometry: {
      type: "MultiLineString",
      coordinates: [
        [
          [100000 + i * 1000, 100000],
          [100100 + i * 1000, 100100],
        ],
      ],
    },
    ...partial,
  };
}
defenceFeature.count = 0;

// A minimal raw row for the contract tests: one short line
// segment, every field in-vocabulary.
function rawRow(partial: Record<string, unknown> = {}) {
  return {
    asset_id: "1",
    asset_name: "Not Available",
    asset_sub_type: "Wall",
    protection_type: "Fluvial",
    asset_maintainer: "Environment Agency",
    asset_operator: "Environment Agency",
    current_condition: "3",
    design_sop: 100,
    design_sop_dqf: "Good",
    current_sop: null,
    water_course_name: "River Test",
    last_inspection_date: "13/05/2026",
    lines: [
      [
        [540000, 180000],
        [540100, 180100],
      ],
    ],
    ...partial,
  };
}

describe("load-flood-defences — the fixture read", () => {
  it("reads the whole subset: 834 features, every one a MultiLineString of BNG lines", async () => {
    const rows = await fixtureRawRows();
    expect(rows).toHaveLength(834);
    for (const row of rows as { lines: unknown[][] }[]) {
      expect(Array.isArray(row.lines)).toBe(true);
      expect(row.lines.length).toBeGreaterThan(0);
      for (const line of row.lines) expect(line.length).toBeGreaterThan(1);
    }
    const read = await readFixture(FIXTURE_DIR);
    expect(read.read).toBe(834);
    expect(read.filed).toBe(834);
    expect(read.expected).toBe(834);
    expect(read.edition).toBe("2026-12-06");
    expect(read.captured).toBe("2026-12-06");
    expect(read.rows).toHaveLength(834);
  });

  it("files the golden nearest defence's fields as published", async () => {
    const filed = processRows(await fixtureRawRows());
    const nearest = filed.find((r) => r.assetId === "73925");
    expect(nearest).toMatchObject({
      assetName: "Not Available",
      assetSubType: "Natural High Ground",
      protectionType: "Fluvial",
      assetMaintainer: "Environment Agency",
      currentCondition: "3",
      designSop: 10,
      currentSop: null,
      waterCourseName: "River Ter",
    });
    expect(nearest!.wkt.startsWith("MULTILINESTRING((")).toBe(true);
    // The transform lands in WGS84 near the golden point.
    expect(nearest!.wkt).toContain("0.6");
  });

  it("the whole fixture read passes the vocabulary contract and the date conversion", async () => {
    const filed = processRows(await fixtureRawRows());
    for (const row of filed) {
      expect(MAINTAINER_VOCABULARY).toContain(row.assetMaintainer);
      expect(OPERATOR_VOCABULARY).toContain(row.assetOperator);
      expect(SUB_TYPE_VOCABULARY).toContain(row.assetSubType);
      if (row.currentCondition !== null)
        expect(CONDITION_VOCABULARY).toContain(row.currentCondition);
      if (row.lastInspectionDate !== null)
        expect(row.lastInspectionDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("the fixture read carries a line per part, and the read is unchanged by the logger", async () => {
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-flood-defences",
      log: (...args: unknown[]) => lines.push(args.join(" ")),
    });
    const read = await readFixture(FIXTURE_DIR, { progress });
    expect(read.read).toBe(834);
    expect(lines).toHaveLength(4);
    expect(lines[3]).toMatch(/progress · fixture 4\/4 parts \(100%\) · 834 features read$/);
    expect(lines.every((l) => !l.startsWith("load-"))).toBe(true);
  });
});

describe("load-flood-defences — golden checks (the prep's verified reads)", () => {
  it("locks the three homes' counts and nearest defences on the BNG plane", async () => {
    const rows = await fixtureRawRows();
    expect(() => checkGoldens(rows)).not.toThrow();
    const stats = Object.fromEntries(homeStats(rows).map((s) => [s.key, s]));
    expect(stats.birkdale.count).toBe(26);
    expect(stats.birkdale.nearest?.assetId).toBe("73925");
    expect(stats.exeter.count).toBe(443);
    expect(stats.exeter.nearest?.subType).toBe("Wall");
    expect(stats.exeter.nearest?.watercourse).toBe("River Lea or Lee");
    expect(stats.epsom.count).toBe(52);
    expect(stats.epsom.nearest?.assetId).toBe("80375");
  });

  it("the sanity band is ±10% of the measured snapshot", () => {
    expect(SNAPSHOT).toBe(141448);
    expect(BAND_LOW).toBe(127303);
    expect(BAND_HIGH).toBe(155593);
  });
});

describe("load-flood-defences — the GeoJSON intake", () => {
  it("a feature converts to the raw row with its BNG lines", () => {
    const row = featureToRow(defenceFeature()) as { asset_id: string; lines: number[][][] };
    expect(row.asset_id).toMatch(/^\d+$/);
    expect(row.lines).toHaveLength(1);
    expect(row.lines[0]).toHaveLength(2);
  });

  it("a bare LineString normalises to a one-member MultiLineString", () => {
    const feature = defenceFeature({
      geometry: {
        type: "LineString",
        coordinates: [
          [100000, 100000],
          [100100, 100100],
        ],
      },
    });
    const row = featureToRow(feature) as { lines: number[][][] };
    expect(row.lines).toHaveLength(1);
    expect(row.lines[0]).toHaveLength(2);
  });

  it("a feature with no geometry fails the run loudly (BUG-418 ruling 4)", () => {
    expect(() => featureToRow(defenceFeature({ geometry: null }))).toThrow(/no geometry/);
  });

  it("a non-line geometry fails the run", () => {
    expect(() =>
      featureToRow(
        defenceFeature({
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 0],
              ],
            ],
          },
        }),
      ),
    ).toThrow(/unsupported geometry type: Polygon/);
    expect(() =>
      featureToRow(defenceFeature({ geometry: { type: "Point", coordinates: [0, 0] } })),
    ).toThrow(/unsupported geometry type: Point/);
  });

  it("a malformed coordinate fails the run", () => {
    expect(() =>
      featureToRow(
        defenceFeature({
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [100000, "x"],
                [100100, 100100],
              ],
            ],
          },
        }),
      ),
    ).toThrow(/not a finite pair/);
    expect(() =>
      featureToRow(
        defenceFeature({
          geometry: { type: "MultiLineString", coordinates: [[[100000, 100000]]] },
        }),
      ),
    ).toThrow(/fewer than 2 points/);
  });

  it("the CRS check accepts the URN and HTTP forms of EPSG:27700 and nothing else", () => {
    expect(isBngCrs(BNG_CRS)).toBe(true);
    expect(
      isBngCrs({
        type: "name",
        properties: { name: "http://www.opengis.net/def/crs/EPSG/0/27700" },
      }),
    ).toBe(true);
    expect(isBngCrs({ type: "name", properties: { name: "urn:ogc:def:crs:EPSG::4326" } })).toBe(
      false,
    );
    expect(isBngCrs(null)).toBe(false);
    expect(isBngCrs({})).toBe(false);
  });

  it("the staged WKT converts back to BNG lines within a centimetre", async () => {
    const filed = processRows(await fixtureRawRows());
    const row = filed.find((r) => r.assetId === "73925")!;
    const raw = (await fixtureRawRows()).find(
      (r) => String((r as { asset_id: unknown }).asset_id) === "73925",
    ) as { lines: number[][][] };
    const back = wktToBngLines(row.wkt);
    expect(back.length).toBe(raw.lines.length);
    for (let i = 0; i < raw.lines.length; i++)
      for (let j = 0; j < raw.lines[i].length; j++) {
        expect(Math.abs(back[i][j][0] - raw.lines[i][j][0])).toBeLessThan(0.01);
        expect(Math.abs(back[i][j][1] - raw.lines[i][j][1])).toBeLessThan(0.01);
      }
    expect(() => wktToBngLines("POINT(0 0)")).toThrow(/not a MULTILINESTRING/);
  });
});

describe("load-flood-defences — the edition stamp and the page size", () => {
  it("the edition is the read-start date in the publisher's local terms", () => {
    // 00:30 UTC is 00:30 in London in December.
    expect(readStartDate(new Date("2026-12-06T00:30:00.000Z"))).toBe("2026-12-06");
    // 23:30 UTC on the 5th is still the 5th in London.
    expect(readStartDate(new Date("2026-12-05T23:30:00.000Z"))).toBe("2026-12-05");
    // 04:30 UTC on the 6th is the 6th in London.
    expect(readStartDate(new Date("2026-12-06T04:30:00.000Z"))).toBe("2026-12-06");
  });

  it("the page size reads FLOOD_PAGE_SIZE, default 500, cap 2000", () => {
    expect(pageSizeFromEnv(undefined)).toBe(500);
    expect(pageSizeFromEnv("")).toBe(500);
    expect(pageSizeFromEnv("1000")).toBe(1000);
    expect(pageSizeFromEnv("2000")).toBe(2000);
    expect(() => pageSizeFromEnv("0")).toThrow(/FLOOD_PAGE_SIZE/);
    expect(() => pageSizeFromEnv("2001")).toThrow(/FLOOD_PAGE_SIZE/);
    expect(() => pageSizeFromEnv("abc")).toThrow(/FLOOD_PAGE_SIZE/);
  });
});

describe("load-flood-defences — the vocabulary contract (D54, fail-closed)", () => {
  it("a person's name as maintainer fails the run — the 'J Smith' case", () => {
    expect(() => processRows([rawRow({ asset_maintainer: "J Smith" })])).toThrow(
      /asset_maintainer "J Smith" is outside the closed vocabulary/,
    );
  });

  it("an out-of-vocabulary operator fails the run the same way", () => {
    expect(() => processRows([rawRow({ asset_operator: "J Smith" })])).toThrow(
      /asset_operator "J Smith" is outside the closed vocabulary/,
    );
  });

  it("a condition outside '' / '0'–'5' fails the run", () => {
    expect(() => processRows([rawRow({ current_condition: "9" })])).toThrow(
      /current_condition "9" is outside the closed vocabulary/,
    );
    expect(() => processRows([rawRow({ current_condition: "Good" })])).toThrow(
      /outside the closed vocabulary/,
    );
  });

  it("an unknown asset sub-type fails the run", () => {
    expect(() => processRows([rawRow({ asset_sub_type: "Castle" })])).toThrow(
      /asset_sub_type "Castle" is outside the closed vocabulary/,
    );
  });

  it("every measured category passes, trimmed — 'Network Rail ' files as 'Network Rail'", () => {
    for (const maintainer of MAINTAINER_VOCABULARY) {
      expect(processRows([rawRow({ asset_maintainer: maintainer })])[0].assetMaintainer).toBe(
        maintainer,
      );
    }
    expect(processRows([rawRow({ asset_maintainer: "Network Rail " })])[0].assetMaintainer).toBe(
      "Network Rail",
    );
    for (const operator of OPERATOR_VOCABULARY)
      expect(() => processRows([rawRow({ asset_operator: operator })])).not.toThrow();
    for (const subType of SUB_TYPE_VOCABULARY)
      expect(() => processRows([rawRow({ asset_sub_type: subType })])).not.toThrow();
  });

  it("the filed condition states pass distinctly: '' is not '0' is not NULL", () => {
    expect(processRows([rawRow({ current_condition: "" })])[0].currentCondition).toBe("");
    expect(processRows([rawRow({ current_condition: "0" })])[0].currentCondition).toBe("0");
    expect(processRows([rawRow({ current_condition: null })])[0].currentCondition).toBeNull();
  });

  it("a feature with no asset_id fails the run", () => {
    expect(() => processRows([rawRow({ asset_id: null })])).toThrow(/no asset_id/);
  });
});

describe("load-flood-defences — the inspection date", () => {
  it("converts the published DD/MM/YYYY form to an ISO date", () => {
    expect(parseInspectionDate("13/05/2026")).toBe("2026-05-13");
    expect(parseInspectionDate("")).toBeNull();
    expect(parseInspectionDate(null)).toBeNull();
  });

  it("any other shape fails the run — the form is part of the contract", () => {
    expect(() => parseInspectionDate("2026-05-13")).toThrow(/DD\/MM\/YYYY/);
    expect(() => parseInspectionDate("31/02/2026")).toThrow(/not a real calendar date/);
  });
});

// --- the paged read, against a fake service ---------------------------

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function okJson(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function pageBody(features: unknown[], numberMatched: number, crs: unknown = BNG_CRS) {
  return { type: "FeatureCollection", crs, numberMatched, features };
}

// A fake OGC service: the oracle (limit=1) answers the total;
// pages answer limit/startIndex slices of the given features.
// behaviours keyed by startIndex override a page: count (a
// moved numberMatched), short (fewer features than asked),
// empty (no features), noFeatures (no features member),
// wrongCrs, errorEnvelope.
function fakeService(
  features: unknown[],
  behaviours: Record<number, Record<string, unknown>> = {},
) {
  const calls: string[] = [];
  const total = features.length;
  const stub = async (url: unknown) => {
    const u = new URL(String(url));
    calls.push(String(url));
    const limit = Number(u.searchParams.get("limit"));
    const startIndex = Number(u.searchParams.get("startIndex") ?? 0);
    if (limit === 1) return okJson({ numberMatched: total });
    const b = behaviours[startIndex] ?? {};
    if (b.errorEnvelope)
      return okJson({ error: { code: 400, message: "Invalid URL" }, numberMatched: total });
    const numberMatched = (b.count as number | undefined) ?? total;
    const crs = b.wrongCrs
      ? { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::4326" } }
      : BNG_CRS;
    if (b.noFeatures) return okJson({ numberMatched, crs });
    if (b.empty) return okJson(pageBody([], numberMatched, crs));
    const want = Math.min(limit, total - startIndex);
    const returned = (b.short as number | undefined) ?? want;
    return okJson(pageBody(features.slice(startIndex, startIndex + returned), numberMatched, crs));
  };
  return { stub, calls };
}

function nearBirkdaleFeature(i: number) {
  return defenceFeature({
    asset_id: String(2000 + i),
    geometry: {
      type: "MultiLineString",
      coordinates: [
        [
          [BIRK_E, BIRK_N],
          [BIRK_E + 100, BIRK_N + 100],
        ],
      ],
    },
  });
}

describe("load-flood-defences — the paged read (fake service, no network)", () => {
  it("reads the whole collection through pages and reconciles exactly", async () => {
    const features = Array.from({ length: 7 }, (_, i) => defenceFeature());
    const { stub } = fakeService(features);
    globalThis.fetch = stub as typeof fetch;
    const read = await readLive({ pageSize: 3, delaysMs: [0] });
    expect(read.read).toBe(7);
    expect(read.filed).toBe(7);
    expect(read.expected).toBe(7);
    expect(read.rows).toHaveLength(7);
    expect(read.geoless).toBe(0);
    expect(read.refetch.refetched).toBe(0);
  });

  it("a count that moves mid-read fails and files nothing", async () => {
    const features = Array.from({ length: 6 }, (_, i) => defenceFeature());
    const { stub } = fakeService(features, { 3: { count: 7 } });
    globalThis.fetch = stub as typeof fetch;
    const staged: unknown[][] = [];
    await expect(
      readLive({
        pageSize: 3,
        delaysMs: [0],
        onRows: async (rows) => {
          staged.push(rows);
        },
      }),
    ).rejects.toThrow(/count moved mid-read \(6 -> 7\)/);
    expect(staged).toHaveLength(1); // the first page was staged; the run still files nothing
  });

  it("an empty page while more remain fails the run", async () => {
    const features = Array.from({ length: 6 }, (_, i) => defenceFeature());
    const { stub } = fakeService(features, { 3: { empty: true } });
    globalThis.fetch = stub as typeof fetch;
    await expect(readLive({ pageSize: 3, delaysMs: [0] })).rejects.toThrow(
      /paging stopped at 3 of 6 features/,
    );
  });

  it("a page with no features array fails the run", async () => {
    const features = Array.from({ length: 6 }, (_, i) => defenceFeature());
    const { stub } = fakeService(features, { 3: { noFeatures: true } });
    globalThis.fetch = stub as typeof fetch;
    await expect(readLive({ pageSize: 3, delaysMs: [0] })).rejects.toThrow(
      /carries no features array/,
    );
  });

  it("a page that does not answer in EPSG:27700 fails the run", async () => {
    const features = Array.from({ length: 6 }, (_, i) => defenceFeature());
    const { stub } = fakeService(features, { 3: { wrongCrs: true } });
    globalThis.fetch = stub as typeof fetch;
    await expect(readLive({ pageSize: 3, delaysMs: [0] })).rejects.toThrow(
      /does not answer in EPSG:27700/,
    );
  });

  it("an error envelope in a page body fails the run", async () => {
    const features = Array.from({ length: 6 }, (_, i) => defenceFeature());
    const { stub } = fakeService(features, { 3: { errorEnvelope: true } });
    globalThis.fetch = stub as typeof fetch;
    await expect(readLive({ pageSize: 3, delaysMs: [0] })).rejects.toThrow(
      /returned an error for the page at startIndex 3/,
    );
  });

  it("a short page is re-fetched once and the fuller page wins (BUG-387)", async () => {
    const features = Array.from({ length: 6 }, (_, i) => defenceFeature());
    let firstShort = true;
    const { stub, calls } = fakeService(features);
    globalThis.fetch = (async (url: unknown) => {
      const u = new URL(String(url));
      if (u.searchParams.get("startIndex") === "3" && firstShort) {
        firstShort = false;
        calls.push(String(url));
        return okJson(pageBody(features.slice(3, 4), 6));
      }
      return stub(url);
    }) as typeof fetch;
    const read = await readLive({ pageSize: 3, delaysMs: [0] });
    expect(read.read).toBe(6);
    expect(read.refetch.refetched).toBe(1);
    expect(read.refetch.recovered).toBe(2);
    expect(calls.filter((c) => c.includes("startIndex=3"))).toHaveLength(2);
  });

  it("checkpoint and resume over a faked paged read (BUG-366)", async () => {
    const features = [
      nearBirkdaleFeature(0),
      nearBirkdaleFeature(1),
      nearBirkdaleFeature(2),
      defenceFeature(),
      defenceFeature(),
      defenceFeature(),
    ];
    const { stub, calls } = fakeService(features);
    globalThis.fetch = stub as typeof fetch;
    const checkpoints: { nextStartIndex: number }[] = [];
    const fakeResume = {
      prepare: async () => ({ resumed: false }),
      flush: async () => {},
      checkpoint: async (args: { nextStartIndex: number }) => {
        checkpoints.push({ nextStartIndex: args.nextStartIndex });
      },
      stagedGoldenRows: async () => [],
    };
    // Run 1: killed while staging the first page.
    await expect(
      readLive({
        pageSize: 3,
        delaysMs: [0],
        resume: fakeResume,
        onRows: async () => {
          throw new Error("killed mid-read");
        },
      }),
    ).rejects.toThrow("killed mid-read");
    expect(checkpoints).toHaveLength(0); // no checkpoint before the staged page is saved
    // Run 2: resumes from the checkpoint; the staged page's
    // rows are rebuilt from staging and counted once.
    const stagedRows = features.slice(0, 3).map((f) => featureToRow(f));
    const resume2 = {
      prepare: async () => ({
        resumed: true,
        checkpoint: {
          next_start_index: 3,
          filed_count: 3,
          read_count: 3,
          edition: "2026-12-06",
          expected: 6,
        },
      }),
      flush: async () => {},
      checkpoint: async (args: { nextStartIndex: number }) => {
        checkpoints.push({ nextStartIndex: args.nextStartIndex });
      },
      stagedGoldenRows: async () => stagedRows,
    };
    calls.length = 0;
    const read = await readLive({
      pageSize: 3,
      delaysMs: [0],
      resume: resume2,
      edition: "2026-12-06",
    });
    expect(read.read).toBe(6);
    expect(read.filed).toBe(6);
    expect(read.expected).toBe(6);
    // The read resumed at startIndex 3 — it never re-fetched
    // the first page.
    expect(calls.some((c) => c.includes("startIndex=0"))).toBe(false);
    expect(calls.some((c) => c.includes("startIndex=3"))).toBe(true);
    // The staged rows were offered to the statistics once:
    // Birkdale counts exactly the 3 near-home features.
    const birkdale = read.homeStats.find((s) => s.key === "birkdale")!;
    expect(birkdale.count).toBe(3);
    expect(checkpoints).toEqual([{ nextStartIndex: 6 }]);
  });
});

describe("load-flood-defences — main releases the pool on every exit (BUG-419)", () => {
  it("main() ends in a finally that releases the client and ends the pool", async () => {
    const source = await readFile(join(process.cwd(), "loaders/load-flood-defences.mjs"), "utf8");
    const main = source.slice(source.indexOf("async function main()"));
    // The rework dropped the old main's finally: the loader
    // printed its summary and then hung on the open pool
    // until the runner's timeout killed it and marked it
    // FAILED — the runner fixture pass failed on both CI
    // runs of this stack (47647213134, 47647231546), and the
    // seed's identical pass failed the Browser job the same
    // way. The finally must survive every future rewrite.
    expect(main).toMatch(
      /} finally \{\n    if \(client\) client\.release\(\);\n    if \(pool\) await pool\.end\(\);\n  \}/,
    );
  });
});
