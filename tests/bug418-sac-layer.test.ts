// BUG-418: Natural England renumbered the Special Areas of
// Conservation layer — the Special_Areas_of_Conservation_England
// service now serves its layer as 1, not 0 (layer 0 returns
// HTTP 400 "layer not found", verified live 6 Dec 2026). The
// loader and the canary both hardcoded FeatureServer/0, so
// the SAC read and the SAC probe both died. The fix is a
// per-service layer id: SAC 1, everything else still 0.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { neCount } from "../loaders/canary.mjs";
import { SERVICES, readServiceLive } from "../loaders/load-nature-designations.mjs";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function okJson(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// Serves a one-feature nature read for any spec, recording
// every URL the loader requests.
function natureStub(spec: { fields: string[] }, seen: string[]) {
  return (async (url: unknown) => {
    const u = String(url);
    seen.push(u);
    if (u.includes("returnCountOnly")) return okJson({ count: 1 });
    if (u.includes("resultOffset"))
      return okJson({
        features: [
          {
            properties: {
              OBJECTID: 1,
              SAC_NAME: "Epping Forest",
              SAC_CODE: "UK0012720",
              SAC_AREA: 100,
              STATUS: "Designated",
              GIS_DATE: "2026-01-01",
              VERSION: 1,
              NAME: "Epping Forest",
              REF_CODE: "1000001",
              MEASURE: 100,
              HYPERLINK: "https://example.invalid/",
              SPA_NAME: "Epping Forest",
              SPA_CODE: "UK9000001",
              CODE: "UK11000",
              AREA: 100,
            },
          },
        ],
      });
    return okJson({
      fields: spec.fields.map((name: string) => ({ name })),
      editingInfo: { dataLastEditDate: Date.parse("2026-01-01") },
      maxRecordCount: 250,
    });
  }) as unknown as typeof fetch;
}

// The layer id each requested URL addresses.
const layerIdsOf = (urls: string[]) => urls.map((u) => /\/FeatureServer\/(\d+)/.exec(u)?.[1]);

describe("BUG-418 SAC layer id (per-service)", () => {
  it("the SAC spec carries layer 1; the other services stay on layer 0", () => {
    // The SERVICES specs are heterogeneous shapes, so the
    // layer id is read through the optional field.
    const layerIdOf = (key: keyof typeof SERVICES) =>
      (SERVICES[key] as { layerId?: number }).layerId ?? 0;
    expect(layerIdOf("sac")).toBe(1);
    expect(layerIdOf("sssi")).toBe(0);
    expect(layerIdOf("spa")).toBe(0);
    expect(layerIdOf("ramsar")).toBe(0);
    expect(layerIdOf("awi")).toBe(0);
    expect(layerIdOf("awiRev")).toBe(0);
  });

  it("the loader reads SAC from FeatureServer/1, never /0", async () => {
    const seen: string[] = [];
    globalThis.fetch = natureStub(SERVICES.sac, seen);
    const result = await readServiceLive(SERVICES.sac, {
      delaysMs: [],
      retryBudgetMs: 30_000,
    });
    expect(result.expected).toBe(1);
    expect(result.features).toHaveLength(1);
    expect(seen.length).toBeGreaterThan(0);
    expect(layerIdsOf(seen).every((id) => id === "1")).toBe(true);
  });

  it("the loader still reads SSSI from FeatureServer/0", async () => {
    const seen: string[] = [];
    globalThis.fetch = natureStub(SERVICES.sssi, seen);
    const result = await readServiceLive(SERVICES.sssi, {
      delaysMs: [],
      retryBudgetMs: 30_000,
    });
    expect(result.expected).toBe(1);
    expect(result.features).toHaveLength(1);
    expect(layerIdsOf(seen).every((id) => id === "0")).toBe(true);
  });
});

describe("BUG-418 SAC layer id in the canary probe", () => {
  it("neCount honours an explicit layer id", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      seen.push(String(url));
      return okJson({ count: 1919 });
    }) as unknown as typeof fetch;
    const n = await neCount("Special_Areas_of_Conservation_England", "1=1", 1);
    expect(n).toBe(1919);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("/FeatureServer/1/query");
  });

  it("neCount still defaults to layer 0 for the other services", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      seen.push(String(url));
      return okJson({ count: 4000 });
    }) as unknown as typeof fetch;
    const n = await neCount("SSSI_England");
    expect(n).toBe(4000);
    expect(seen[0]).toContain("/FeatureServer/0/query");
  });

  it("the SAC probe passes the renumbered layer id", () => {
    const canary = readFileSync(join(process.cwd(), "loaders/canary.mjs"), "utf8");
    expect(canary).toContain("const SAC_LAYER_ID = 1;");
    const probeSac = /function probeSac\(\)[\s\S]*?\n}\n/.exec(canary)?.[0] ?? "";
    expect(probeSac).toContain("SAC_LAYER_ID");
  });
});
