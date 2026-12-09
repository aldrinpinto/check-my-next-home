import { describe, expect, it } from "vitest";

import type { AddressResolution } from "../lib/address";
import { buildCrimeBundleCached, type BundleCache, type BundleVersion } from "../lib/bundle-cache";
import type { CrimeDataSource } from "../lib/crime";

// BUG-442 — the miss-path compute is shared between
// concurrent serves for the same key and version.
// The checking screen's part calls and the streamed
// results behind it arrive together, and on a cold
// postcode each would otherwise run the same build for
// the same bundle. The proof here is at the cached
// builder, with a fake source and a fake cache: two
// concurrent calls for one crime bundle must run the
// slow load once, not twice.
//
// The not-filed bundle is the probe: the fake source
// files nothing, so the load is attempted and the
// bundle is never written (the not-filed state is a
// retry in disguise) — the sharing is visible in the
// load count alone, with no cache write in the way.

const RESOLUTION = {
  rung: 1,
  directory: { postcode: "CM3 2JT" },
} as unknown as AddressResolution;

const VERSION_A: BundleVersion = { stamps: {}, guards: { crimeMonths: 12 } };
const VERSION_B: BundleVersion = { stamps: {}, guards: { crimeMonths: 11 } };

function fakeCache(versionFor: () => Promise<BundleVersion | null>): BundleCache {
  return {
    versionFor: async () => versionFor(),
    readEntry: async () => null,
    writeEntry: async () => {},
  };
}

describe("BUG-442 — concurrent serves share one miss-path compute", () => {
  it("two concurrent crime builds run the load once", async () => {
    let loadCalls = 0;
    const source: CrimeDataSource = {
      crimeAnswer: async () => null,
      loadPostcode: async () => {
        loadCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    };
    const cache = fakeCache(async () => VERSION_A);
    const [first, second] = await Promise.all([
      buildCrimeBundleCached(RESOLUTION, source, cache),
      buildCrimeBundleCached(RESOLUTION, source, cache),
    ]);
    expect(loadCalls).toBe(1);
    expect(first).toEqual(second);
    expect(first.kind).toBe("crime");
  });

  it("a failed compute evicts — the next serve recomputes", async () => {
    let answerCalls = 0;
    let loadCalls = 0;
    const source: CrimeDataSource = {
      crimeAnswer: async () => {
        answerCalls += 1;
        if (answerCalls === 1) throw new Error("database down");
        return null;
      },
      loadPostcode: async () => {
        loadCalls += 1;
      },
    };
    const cache = fakeCache(async () => VERSION_A);
    const outcomes = await Promise.allSettled([
      buildCrimeBundleCached(RESOLUTION, source, cache),
      buildCrimeBundleCached(RESOLUTION, source, cache),
    ]);
    // Both callers joined the one failed compute.
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    // The next serve recomputes instead of re-serving the failure.
    const third = await buildCrimeBundleCached(RESOLUTION, source, cache);
    expect(third.kind).toBe("crime");
    expect(loadCalls).toBe(1);
  });

  it("different versions never share a compute", async () => {
    let loadCalls = 0;
    const source: CrimeDataSource = {
      crimeAnswer: async () => null,
      loadPostcode: async () => {
        loadCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    };
    // A filing landed between the two serves' version reads.
    const versions = [VERSION_A, VERSION_B];
    const cache = fakeCache(async () => versions.shift() ?? VERSION_A);
    await Promise.all([
      buildCrimeBundleCached(RESOLUTION, source, cache),
      buildCrimeBundleCached(RESOLUTION, source, cache),
    ]);
    expect(loadCalls).toBe(2);
  });
});
