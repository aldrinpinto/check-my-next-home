import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { newestNoiseRound } from "../loaders/canary.mjs";

// Noise Round 5 watch (Dec 2026 refresh audit, item 5): the
// pure scan of the capabilities documents the defra-noise
// probe already fetches — the highest Round_N it names. Alert
// only: a round newer than 4 warns in the canary, and no load
// ever starts from it. The WCS tile loop is untouched.

const ROAD_ROUND_4 = `<WMS_Capabilities><Layer><Name>Road_Noise_Lday_England_Round_4_All</Name></Layer><Layer><Name>Road_Noise_Lnight_England_Round_4_All</Name></Layer></WMS_Capabilities>`;
const RAIL_ROUND_4 = `<WMS_Capabilities><Layer><Name>Rail_Noise_Lday_England_Round_4_All</Name></Layer></WMS_Capabilities>`;
const AIRPORT_NO_ROUND = `<WMS_Capabilities><Layer><Name>Airport_Noise_ALL_Lday</Name></Layer></WMS_Capabilities>`;
const ROAD_ROUND_5 = `<WMS_Capabilities><Layer><Name>Road_Noise_Lday_England_Round_5_All</Name></Layer><Layer><Name>Road_Noise_Lnight_England_Round_4_All</Name></Layer></WMS_Capabilities>`;

describe("newestNoiseRound", () => {
  it("reads 4 from the Round 4 capabilities", () => {
    expect(newestNoiseRound([ROAD_ROUND_4, RAIL_ROUND_4, AIRPORT_NO_ROUND])).toBe(4);
  });

  it("reads 0 when no layer names a round (the airport service)", () => {
    expect(newestNoiseRound([AIRPORT_NO_ROUND])).toBe(0);
    expect(newestNoiseRound([])).toBe(0);
    expect(newestNoiseRound([""])).toBe(0);
  });

  it("reads the highest round across all three documents", () => {
    expect(newestNoiseRound([ROAD_ROUND_5, RAIL_ROUND_4, AIRPORT_NO_ROUND])).toBe(5);
    expect(newestNoiseRound([ROAD_ROUND_4, ROAD_ROUND_5])).toBe(5);
  });

  it("a Round 10 beats a Round 9 — numeric, not lexical", () => {
    const round9 = ROAD_ROUND_4.replace(/Round_4/g, "Round_9");
    const round10 = ROAD_ROUND_4.replace(/Round_4/g, "Round_10");
    expect(newestNoiseRound([round9, round10])).toBe(10);
  });
});

describe("noise Round 5 watch wiring", () => {
  it("the probe scans the fetched capabilities and warns on a newer round", () => {
    const canary = readFileSync(join(process.cwd(), "loaders/canary.mjs"), "utf8");
    expect(canary).toContain("newestNoiseRound");
    expect(canary).toContain("newestRound > 4");
    expect(canary).toContain("a Round ${newestRound} layer has appeared");
    expect(canary).toContain("no load starts automatically");
  });
});
