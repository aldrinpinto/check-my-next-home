import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  floodDefencesRecordCheck,
  floodDefencesServiceCheck,
} from "../loaders/canary-flood-defences.mjs";

// Flood defences canary probe (plan step M6.27, rewritten
// at the BUG-418 build, 6 Dec 2026): the pure shape checks
// over the CKAN package record and the OGC API Features
// service, exercised against the record captured live on
// 6 Dec 2026 (its result object is reproduced here in the
// fields the probe reads, so the test runs offline). The
// GeoPackage zip the old probe asserted is gone since
// 30 Nov 2026 — that is what raised this half of BUG-418 —
// so the record check no longer asserts it, and a record
// without any GeoPackage resource still passes.

const CAPTURED_RECORD = {
  name: "aims-spatial-flood-defences-inc-standardised-attributes",
  notes:
    "This record is for Approval for Access product AfA345. \n\n" +
    "The Environment Agency's (EA) Spatial Flood defences layer is the only comprehensive " +
    "and up-to-date dataset in England that shows flood defences currently owned, managed " +
    "or inspected by the EA.",
  resources: [
    {
      name: "AIMS Spatial Flood Defences Product Description.pdf",
      format: "PDF",
      url: "https://environment.data.gov.uk/api/file/download?fileDataSetId=3aa34e3d-1d6d-4345-a655-64a683e06b6b&fileName=AIMS Spatial Flood Defences Product Description.pdf",
    },
    {
      name: "Spatial_Flood_Defences_Inc_Standardised_Attributes_Download",
      format: "",
      url: "https://environment.data.gov.uk/explore/8e5be50f-d465-11e4-ba9a-f0def148f590?download=true",
    },
    {
      name: "Spatial_Flood_Defences_Inc_Standardised_Attributes_WMS",
      format: "",
      url: "https://environment.data.gov.uk/spatialdata/spatial-flood-defences-including-standardised-attributes/wms",
    },
    {
      name: "Spatial_Flood_Defences_Inc_Standardised_Attributes_WFS",
      format: "",
      url: "https://environment.data.gov.uk/spatialdata/spatial-flood-defences-including-standardised-attributes/wfs",
    },
    {
      name: "OGC API - Features service",
      format: "",
      url: "https://environment.data.gov.uk/spatialdata/spatial-flood-defences-including-standardised-attributes/ogc/features/v1",
    },
  ],
};

const CAPTURED_SERVICE = {
  landing: { title: "OGC API - Features", description: "OGC API Features" },
  collections: {
    collections: [
      {
        id: "Spatial_Flood_Defences_Including_Standardised_Attributes",
        title: "Spatial Flood Defences",
      },
    ],
  },
  items: { numberMatched: 141448, features: [] },
};

describe("flood defences canary (BUG-418): the CKAN record check", () => {
  it("the captured live record passes, with its five resources counted", () => {
    expect(floodDefencesRecordCheck(CAPTURED_RECORD)).toEqual({ resources: 5 });
  });

  it("a record without any GeoPackage resource still passes — the zip is gone, not the data", () => {
    const withoutGpkg = { ...CAPTURED_RECORD };
    expect(floodDefencesRecordCheck(withoutGpkg)).toEqual({ resources: 5 });
  });

  it("a record that no longer names AfA345 fails — the record's identity changed", () => {
    expect(() =>
      floodDefencesRecordCheck({ ...CAPTURED_RECORD, notes: "Some other product." }),
    ).toThrow(/no longer names the AfA345 product/);
  });

  it("a differently-named record fails", () => {
    expect(() =>
      floodDefencesRecordCheck({ ...CAPTURED_RECORD, name: "some-other-package" }),
    ).toThrow(/not aims-spatial-flood-defences-inc-standardised-attributes/);
  });

  it("a non-object record fails", () => {
    expect(() => floodDefencesRecordCheck(null)).toThrow(/not an object/);
  });
});

describe("flood defences canary (BUG-418): the OGC service check", () => {
  it("the captured live service answers pass, with the count returned", () => {
    expect(floodDefencesServiceCheck(CAPTURED_SERVICE)).toEqual({ numberMatched: 141448 });
  });

  it("a collections document that no longer lists the collection fails", () => {
    expect(() =>
      floodDefencesServiceCheck({ ...CAPTURED_SERVICE, collections: { collections: [] } }),
    ).toThrow(/no longer lists Spatial_Flood_Defences_Including_Standardised_Attributes/);
  });

  it("an items count of zero fails", () => {
    expect(() =>
      floodDefencesServiceCheck({ ...CAPTURED_SERVICE, items: { numberMatched: 0 } }),
    ).toThrow(/not above zero/);
  });

  it("an items answer with no count fails", () => {
    expect(() =>
      floodDefencesServiceCheck({ ...CAPTURED_SERVICE, items: { features: [] } }),
    ).toThrow(/not above zero/);
  });

  it("a landing page with no title fails", () => {
    expect(() =>
      floodDefencesServiceCheck({ ...CAPTURED_SERVICE, landing: { description: "no title" } }),
    ).toThrow(/does not answer with a title/);
  });
});

describe("flood defences canary (BUG-418): the wiring", () => {
  it("canary.mjs imports and runs the flood-defences probe in the monthly sweep", () => {
    const canary = readFileSync(join(process.cwd(), "loaders/canary.mjs"), "utf8");
    expect(canary).toContain("canary-flood-defences.mjs");
    expect(canary).toContain("probeFloodDefences");
    expect(canary).toContain('run("flood-defences", probeFloodDefences)');
  });

  it("the probe's log line names both halves it watches", () => {
    const probe = readFileSync(join(process.cwd(), "loaders/canary-flood-defences.mjs"), "utf8");
    expect(probe).toContain("AfA345");
    expect(probe).toContain("OGC service lists the defences collection");
  });
});
