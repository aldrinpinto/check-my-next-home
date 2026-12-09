// The staged flood build (founder ruling, 9 Dec 2026):
// one build per postcode, shared by the flood part, the
// streamed results and the per-layer progress endpoints.
// Each layer's promise resolves when its read lands —
// the checking screen's sub-steps advance on those
// settlements, never on timers — and the bundle is the
// same build's composition, never a second build.
import { describe, expect, it } from "vitest";
import type { AddressResolution, DirectoryPostcode } from "../lib/address";
import { floodBuildFor, type BundleCache, type BundleVersion } from "../lib/bundle-cache";
import {
  startFloodBuild,
  type FloodBundle,
  type FloodClimateFacts,
  type FloodClimateLayerType,
  type FloodDataSource,
  type FloodDefencesFacts,
  type FloodLayerFacts,
  type FloodLayerType,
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// A source whose reads land only when the test releases
// them, so the test can watch the layers settle one by
// one while the bundle still waits.
class StagedFakeSource implements FloodDataSource {
  layerGates = new Map<FloodLayerType, ReturnType<typeof deferred<FloodLayerFacts>>>();
  climateGates = new Map<FloodClimateLayerType, ReturnType<typeof deferred<FloodClimateFacts>>>();
  defencesGate = deferred<FloodDefencesFacts>();
  failLayer: FloodLayerType | null = null;

  async layerFacts(layer: FloodLayerType) {
    if (this.failLayer === layer) throw new Error(`the ${layer} read failed`);
    const gate = deferred<FloodLayerFacts>();
    this.layerGates.set(layer, gate);
    return gate.promise;
  }
  async defencesNear() {
    return this.defencesGate.promise;
  }
  async climateFacts(layer: FloodClimateLayerType) {
    const gate = deferred<FloodClimateFacts>();
    this.climateGates.set(layer, gate);
    return gate.promise;
  }
  async mapFacts() {
    return { polygons: [], streets: [], homeStreet: null };
  }

  releaseAll() {
    for (const gate of this.layerGates.values()) gate.resolve(LAYER_FACTS);
    for (const gate of this.climateGates.values()) gate.resolve(NO_CLIMATE);
    this.defencesGate.resolve(NO_DEFENCES);
  }
}

class FakeCache implements BundleCache {
  version: BundleVersion | null = { stamps: {}, guards: {} };
  entry: { version: BundleVersion; bundle: unknown } | null = null;
  writes: unknown[] = [];
  async versionFor() {
    return this.version;
  }
  async readEntry() {
    return this.entry;
  }
  async writeEntry(
    postcode: string,
    brain: string,
    rung: number,
    homeKey: string,
    version: BundleVersion,
    bundle: unknown,
  ) {
    this.writes.push({ postcode, brain, rung, homeKey, version, bundle });
  }
}

const LAYER_KEYS = ["flood_zone", "rofrs", "rofsw", "defences", "rofrs_cc", "rofsw_cc"] as const;

describe("the staged flood build", () => {
  it("resolves each layer as its read lands, before the bundle settles", async () => {
    const source = new StagedFakeSource();
    const build = startFloodBuild(BIRKDALE_HOME, source);
    // The first read lands; its layer resolves done while
    // the bundle still waits on the other reads.
    source.layerGates.get("flood_zone")!.resolve(LAYER_FACTS);
    await expect(build.layers.flood_zone).resolves.toEqual({ state: "done" });
    let bundleSettled = false;
    void build.bundle.then(() => {
      bundleSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(bundleSettled).toBe(false);
    // The rest land; every layer is done and the bundle
    // is the same build's served answer.
    source.releaseAll();
    const bundle = await build.bundle;
    expect(bundle.kind).toBe("flood");
    expect(bundle.flood.state).toBe("served");
    for (const key of LAYER_KEYS) {
      await expect(build.layers[key]).resolves.toEqual({ state: "done" });
    }
  });

  it("rejects the failed layer and fails the bundle, while the other layers still land", async () => {
    const source = new StagedFakeSource();
    source.failLayer = "rofrs";
    const build = startFloodBuild(BIRKDALE_HOME, source);
    await expect(build.layers.rofrs).rejects.toThrow("the rofrs read failed");
    await expect(build.bundle).rejects.toThrow("the rofrs read failed");
    // The reads are independent (BUG-178): the other
    // layers still land, only the bundle fails.
    source.layerGates.get("flood_zone")!.resolve(LAYER_FACTS);
    await expect(build.layers.flood_zone).resolves.toEqual({ state: "done" });
  });

  it("answers not-applicable for the named states, with no layer reads at all", async () => {
    const source = new StagedFakeSource();
    const widerArea: AddressResolution = {
      rung: 3,
      kind: "wider-area",
      outward: "CM3",
      label: "Hatfield Peverel",
      postcodeCount: 120,
    };
    const rung3 = startFloodBuild(widerArea, source);
    for (const key of LAYER_KEYS) {
      await expect(rung3.layers[key]).resolves.toEqual({ state: "not-applicable" });
    }
    await expect(rung3.bundle).resolves.toMatchObject({ rung: 3, kind: "wider-area" });
    // Wales: the Environment Agency's maps cover England
    // only, so the build serves the not-covered state.
    const walesDir: DirectoryPostcode = {
      ...BIRKDALE_DIR,
      postcode: "CF10 1AA",
      latitude: 51.481,
      longitude: -3.179,
      lsoaCode: "W01000001",
    };
    const wales = startFloodBuild(home(walesDir), source);
    for (const key of LAYER_KEYS) {
      await expect(wales.layers[key]).resolves.toEqual({ state: "not-applicable" });
    }
    await expect(wales.bundle).resolves.toMatchObject({ kind: "not-covered" });
    // No source read ran for either named state.
    expect(source.layerGates.size).toBe(0);
    expect(source.climateGates.size).toBe(0);
  });

  it("serves a filed bundle's layers as done at once, with no source read and no cache write", async () => {
    // First file the answer, through the plain build.
    const source = new StagedFakeSource();
    const built = startFloodBuild(BIRKDALE_HOME, source);
    source.releaseAll();
    const stored: FloodBundle = await built.bundle;
    expect(stored.flood.state).toBe("served");

    const cache = new FakeCache();
    cache.entry = { version: cache.version as BundleVersion, bundle: stored };
    const freshSource = new StagedFakeSource();
    const build = floodBuildFor(BIRKDALE_HOME, freshSource, cache);
    for (const key of LAYER_KEYS) {
      await expect(build.layers[key]).resolves.toEqual({ state: "done" });
    }
    await expect(build.bundle).resolves.toEqual(stored);
    // The hit needed no read at all, and a hit writes
    // nothing back.
    expect(freshSource.layerGates.size).toBe(0);
    expect(cache.writes).toEqual([]);
  });

  it("writes the fresh bundle to the cache on a miss", async () => {
    const cache = new FakeCache();
    const source = new StagedFakeSource();
    const build = floodBuildFor(BIRKDALE_HOME, source, cache);
    // The miss path probes the cache first (two awaits),
    // so the build — and its gates — only start on a
    // later microtask; flush before releasing, or the
    // release lands on gates that do not exist yet and
    // the bundle waits forever.
    for (let i = 0; i < 10 && source.layerGates.size === 0; i++) await Promise.resolve();
    expect(source.layerGates.size).toBe(3);
    source.releaseAll();
    const bundle = await build.bundle;
    expect(bundle.flood.state).toBe("served");
    expect(cache.writes).toHaveLength(1);
    const written = cache.writes[0] as { bundle: FloodBundle };
    expect(written.bundle.flood.state).toBe("served");
  });
});
