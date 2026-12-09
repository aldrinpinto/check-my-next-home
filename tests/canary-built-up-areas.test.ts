import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseBuaServices } from "../loaders/canary.mjs";

// Built-up areas edition check (Dec 2026 refresh audit, item 4):
// the pure parse of the ArcGIS services directory — the BUA
// services it names, and which of them are newer than the filed
// December 2024 edition (main_ONS_BUA_2024_EW_V2). The probe
// itself is one GET on the directory; these tests run offline
// against a captured-shaped directory listing.

const DIRECTORY_WITH_PINNED_ONLY = {
  services: [
    { name: "Hosted/Built_Up_Areas_December_2024_Boundaries_EW_BGG_V2", type: "FeatureServer" },
    { name: "main_ONS_BUA_2024_EW_V2", type: "FeatureServer" },
    { name: "main_ONS_BUA_2021_EW_V1", type: "FeatureServer" },
    { name: "Some_Other_Service", type: "MapServer" },
  ],
};

const DIRECTORY_WITH_NEWER = {
  services: [
    { name: "main_ONS_BUA_2024_EW_V2", type: "FeatureServer" },
    { name: "main_ONS_BUA_2026_EW_V1", type: "FeatureServer" },
    { name: "main_ONS_BUA_2024_EW_V3", type: "FeatureServer" },
  ],
};

describe("parseBuaServices", () => {
  it("finds the pinned service and reports no newer edition", () => {
    const { pinned, found, newer } = parseBuaServices(DIRECTORY_WITH_PINNED_ONLY);
    expect(pinned).toEqual({ year: 2024, version: 2 });
    expect(found).toEqual([
      { year: 2024, version: 2, name: "main_ONS_BUA_2024_EW_V2" },
      { year: 2021, version: 1, name: "main_ONS_BUA_2021_EW_V1" },
    ]);
    expect(newer).toEqual([]);
  });

  it("flags a newer year and a newer version of the same year", () => {
    const { newer } = parseBuaServices(DIRECTORY_WITH_NEWER);
    expect(newer).toEqual([
      { year: 2026, version: 1, name: "main_ONS_BUA_2026_EW_V1" },
      { year: 2024, version: 3, name: "main_ONS_BUA_2024_EW_V3" },
    ]);
  });

  it("an older version of the pinned year is not newer", () => {
    const { newer } = parseBuaServices({
      services: [{ name: "main_ONS_BUA_2024_EW_V1", type: "FeatureServer" }],
    });
    expect(newer).toEqual([]);
  });

  it("a service name with a folder prefix still matches on its last part", () => {
    const { found } = parseBuaServices({
      services: [{ name: "Hosted/main_ONS_BUA_2024_EW_V2", type: "FeatureServer" }],
    });
    expect(found).toEqual([{ year: 2024, version: 2, name: "main_ONS_BUA_2024_EW_V2" }]);
  });

  it("fails when the directory carries no services list, or no BUA service at all", () => {
    expect(() => parseBuaServices({})).toThrow("carries no services list");
    expect(() => parseBuaServices({ services: [] })).toThrow("names no Built Up Areas service");
    expect(() =>
      parseBuaServices({ services: [{ name: "Something_Else", type: "MapServer" }] }),
    ).toThrow("names no Built Up Areas service");
  });
});

describe("built-up-areas probe registration", () => {
  it("runs in the canary pass, after aqma", () => {
    const canary = readFileSync(join(process.cwd(), "loaders/canary.mjs"), "utf8");
    expect(canary).toContain("probeBuiltUpAreas");
    expect(canary).toContain('await run("built-up-areas", probeBuiltUpAreas)');
    const aqmaAt = canary.indexOf('await run("aqma", probeAqma)');
    const buaAt = canary.indexOf('await run("built-up-areas", probeBuiltUpAreas)');
    expect(buaAt).toBeGreaterThan(aqmaAt);
  });
});
