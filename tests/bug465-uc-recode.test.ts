// BUG-465 — the national UC pull recodes geography to
// LSOAs explicitly, in chunks, and a below-band pull fails
// loudly instead of filing 0 rows as a success.
// Fail-before: every test here must fail on the unfixed
// loader — the unrecoded pull files 0 rows and exits 0,
// there is no chunked recode, no merged band check, no
// "re-post did not recover" warning, and the summary prints
// "no new month" for months that were attempted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DATABASES,
  GOLDEN_VALUES,
  HOUSEHOLDS_MISSING_LSOAS,
  LSOA_CHUNK_SIZE,
  createRunStats,
  createUcGoldenTally,
  fetchDiscovery,
  fetchNationalLsoaCodes,
  fixtureRoutes,
  goldenChecks,
  parseTableResponse,
  pullNationalSeries,
  pullUcSeries,
  streamUcRows,
} from "../loaders/load-dwp-uc.mjs";
import { createProgressLogger } from "../loaders/progress.mjs";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.STATXPLORE_API_KEY;
});

const DWP_FIXTURE_DIR = join(process.cwd(), "tests/fixtures/dwp-uc");
const PEOPLE = DATABASES[0] as never;
const HOUSEHOLDS = DATABASES[1] as never;
const PEOPLE_MEASURE = "str:count:UC_Monthly:V_F_UC_CASELOAD_FULL";
const HOUSEHOLDS_MEASURE = "str:count:UC_Households:V_F_UC_HOUSEHOLDS";

// The shapes the tests lean on: one loader row, and the
// table request body the stubs echo back.
type UcRow = { series: string; month: string; lsoaCode: string; count: number };
type TableRequestBody = {
  dimensions: string[][];
  recodes: Record<string, { map: string[][] }>;
  measures: string[];
};

function readFixture(name: string) {
  return JSON.parse(readFileSync(join(DWP_FIXTURE_DIR, name), "utf8"));
}

// The national list, as lsoa_bases holds it: 35,672 E&W
// LSOAs, sequential codes — the three golden codes sit
// inside it (E01003511, E01021395, E01030396).
function nationalCodes(count = 35672): string[] {
  const out: string[] = [];
  for (let i = 1; i <= count; i += 1) out.push(`E01${String(i).padStart(6, "0")}`);
  return out;
}

function schemaNodes() {
  const byId = new Map<string, unknown>();
  for (const file of [
    "uc-monthly-database.json",
    "uc-monthly-date-field.json",
    "uc-monthly-date-valueset.json",
    "uc-monthly-geography-group.json",
    "uc-monthly-coa-field.json",
    "uc-monthly-lsoa-valueset.json",
    "uc-households-database.json",
    "uc-households-date-field.json",
    "uc-households-date-valueset.json",
    "uc-households-geography-group.json",
    "uc-households-coa-field.json",
    "uc-households-lsoa-valueset.json",
  ]) {
    const node = JSON.parse(readFileSync(join(DWP_FIXTURE_DIR, "schema", file), "utf8")) as {
      id: string;
    };
    byId.set(node.id, node);
  }
  return byId;
}

// A Stat-Xplore that answers a recoded query the way the
// live one does: the response carries exactly the areas
// the query named (values 1, except the locked golden
// values for golden code+month pairs). To an UNRECODED
// query it answers as live DWP does (BUG-465's probe):
// the 2 aggregate items only — 0 LSOAs.
function echoFetch(options: { aggregatesOnly?: boolean; shortFirstPerSeries?: boolean } = {}) {
  const byId = schemaNodes();
  const posts: { measure: string; body: TableRequestBody }[] = [];
  const shorted = new Set<string>();
  const fetchStub = async (url: string, init?: { body?: string }) => {
    if (url.includes("/schema/")) {
      const id = decodeURIComponent(url.split("/schema/")[1]);
      const node = byId.get(id);
      if (!node) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => node };
    }
    const body = JSON.parse(init?.body ?? "{}") as TableRequestBody;
    const measure = body.measures?.[0] ?? "";
    posts.push({ measure, body });
    return { ok: true, status: 200, json: async () => echoTable(body, measure, options, shorted) };
  };
  return { fetchStub, posts };
}

function echoTable(
  body: TableRequestBody,
  measure: string,
  options: { aggregatesOnly?: boolean; shortFirstPerSeries?: boolean },
  shorted: Set<string>,
) {
  const dateFieldId = body.dimensions[0][0];
  const geoFieldId = body.dimensions[1][0];
  const series = measure === PEOPLE_MEASURE ? "uc_people" : "uc_households";
  const monthIds = (body.recodes[dateFieldId]?.map ?? []).map((m: string[]) => m[0]);
  const months = monthIds.map((id: string) => {
    const m = /:(\d{4})(\d{2})$/.exec(id);
    return `${m?.[1]}-${m?.[2]}`;
  });
  let geoItems: { uris: string[]; labels?: string[] }[] = [];
  const named = (body.recodes[geoFieldId]?.map ?? []).map((g: string[]) => g[0]);
  if (options.aggregatesOnly || named.length === 0) {
    const prefix = geoFieldId.replace(/^str:field:/, "str:value:");
    geoItems = [
      { uris: [`${prefix}:V_C_MASTERGEOG21_GB:K03000001`], labels: ["Great Britain"] },
      { uris: [`${prefix}:V_C_MASTERGEOG21_GB:ZZXXXXXXX`], labels: ["Unassigned"] },
    ];
  } else {
    let codes = named;
    if (options.shortFirstPerSeries && !shorted.has(measure) && codes.length > 1) {
      shorted.add(measure);
      codes = codes.slice(0, Math.floor(codes.length / 2));
    }
    geoItems = codes.map((uri: string) => ({ uris: [uri] }));
  }
  const values = months.map((month: string) =>
    geoItems.map((item) => {
      const code = /[EW]01\d{6}/.exec(item.uris[0])?.[0];
      if (!code) return 7412000; // an aggregate cell — never filed
      return (
        (GOLDEN_VALUES as Record<string, Record<string, Record<string, number>>>)[series]?.[
          month
        ]?.[code] ?? 1
      );
    }),
  );
  return {
    fields: [
      { uri: dateFieldId, items: monthIds.map((uri: string) => ({ uris: [uri] })) },
      { uri: geoFieldId, items: geoItems },
    ],
    cubes: { [measure]: { values } },
  };
}

describe("BUG-465 — the national pull recodes geography to LSOAs explicitly, in chunks", () => {
  it("reads the full LSOA list from lsoa_bases", async () => {
    const codes = nationalCodes();
    const pool = {
      query: async (sql: string) => {
        expect(sql).toMatch(/FROM lsoa_bases/);
        return { rows: codes.map((c) => ({ lsoa_code: c })) };
      },
    };
    expect(await fetchNationalLsoaCodes(pool as never)).toEqual(codes);
  });

  it("refuses a partial lsoa_bases filing — the list itself must clear the band", async () => {
    const pool = {
      query: async () => ({
        rows: nationalCodes(100).map((c) => ({ lsoa_code: c })),
      }),
    };
    await expect(fetchNationalLsoaCodes(pool as never)).rejects.toThrow(
      /outside the .* band around the published 35,672/,
    );
  });

  it("an unrecoded national pull is refused — the shape that filed 0 rows no longer exists", async () => {
    process.env.STATXPLORE_API_KEY = "test-key";
    const { fetchStub } = echoFetch();
    vi.stubGlobal("fetch", fetchStub);
    const discovery = await fetchDiscovery(
      PEOPLE,
      fixtureRoutes(DWP_FIXTURE_DIR, PEOPLE, readFixture("uc-people-table.json")),
    );
    await expect(
      pullUcSeries(PEOPLE, {
        months: ["2026-05"],
        discovery,
        fetchOpts: { delaysMs: [] },
      }),
    ).rejects.toThrow(/recodes geography to LSOAs explicitly \(BUG-465\)/);
  });

  it("chunks the recode and files the golden LSOAs with the locked values intact", async () => {
    process.env.STATXPLORE_API_KEY = "test-key";
    const { fetchStub, posts } = echoFetch();
    vi.stubGlobal("fetch", fetchStub);
    const codes = nationalCodes();
    const allRows: UcRow[] = [];
    const cases = [
      { entry: PEOPLE, file: "uc-people-table.json", months: ["2026-03", "2026-04", "2026-05"] },
      {
        entry: HOUSEHOLDS,
        file: "uc-households-table.json",
        months: ["2026-02", "2026-03", "2026-04"],
      },
    ];
    for (const { entry, file, months } of cases) {
      const discovery = await fetchDiscovery(
        entry,
        fixtureRoutes(DWP_FIXTURE_DIR, entry, readFixture(file)),
      );
      const { mergedLsoas } = await pullNationalSeries(entry, {
        months,
        nationalLsoaCodes: codes,
        chunkSize: 1000,
        discovery,
        fetchOpts: { delaysMs: [] },
        onChunk: (json: unknown) => {
          allRows.push(...(parseTableResponse(json as never, entry, discovery) as UcRow[]));
        },
      });
      expect(mergedLsoas).toBe(
        (entry as { series: string }).series === "uc_people" ? 35672 : 35671,
      );
    }
    expect(allRows).toHaveLength(3 * 35672 + 3 * 35671);
    const at = (series: string, month: string, code: string) =>
      allRows.find((r) => r.series === series && r.month === month && r.lsoaCode === code)?.count;
    expect(at("uc_people", "2026-05", "E01021395")).toBe(117);
    expect(at("uc_people", "2026-05", "E01003511")).toBe(383);
    expect(at("uc_people", "2026-05", "E01030396")).toBe(93);
    expect(at("uc_households", "2026-04", "E01021395")).toBe(105);
    expect(at("uc_households", "2026-04", "E01030396")).toBe(83);
    expect(goldenChecks(allRows as never, { full: true })).toEqual([]);
    // Every POST recoded geography, in chunks of at most
    // 1,000, and the chunks cover the national list —
    // households minus the gap code it cannot name.
    const geoFieldOf = (body: TableRequestBody) => body.dimensions[1][0];
    for (const measure of [PEOPLE_MEASURE, HOUSEHOLDS_MEASURE]) {
      const seriesPosts = posts.filter((p) => p.measure === measure);
      expect(seriesPosts).toHaveLength(36);
      for (const p of seriesPosts) {
        const geoMap = p.body.recodes[geoFieldOf(p.body)]?.map ?? [];
        expect(geoMap.length).toBeGreaterThan(0);
        expect(geoMap.length).toBeLessThanOrEqual(1000);
      }
      const named = new Set(
        seriesPosts.flatMap((p) =>
          (p.body.recodes[geoFieldOf(p.body)]?.map ?? []).map(
            (g: string[]) => /[EW]01\d{6}/.exec(g[0])?.[0],
          ),
        ),
      );
      expect(named.size).toBe(measure === PEOPLE_MEASURE ? 35672 : 35671);
      if (measure === HOUSEHOLDS_MEASURE) expect(named.has("E01003511")).toBe(false);
    }
    expect(LSOA_CHUNK_SIZE).toBe(1000);
  }, 60_000);

  it("a 0-LSOA pull fails the run loudly — nothing streams, nothing files", async () => {
    process.env.STATXPLORE_API_KEY = "test-key";
    const { fetchStub } = echoFetch({ aggregatesOnly: true });
    vi.stubGlobal("fetch", fetchStub);
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-dwp-uc",
      log: (...args: unknown[]) => lines.push(args.join(" ")),
    });
    const streamed: unknown[] = [];
    await expect(
      streamUcRows(
        { kind: "live" },
        {},
        async (batch: unknown[]) => {
          streamed.push(...batch);
        },
        { progress, nationalLsoaCodes: nationalCodes(), chunkSize: 1000 },
      ),
    ).rejects.toThrow(/below the .* floor \(BUG-465\)/);
    expect(streamed).toHaveLength(0);
    expect(lines.some((l) => /re-post did not recover \(BUG-465\)/.test(l))).toBe(true);
  }, 60_000);

  it("a recovered re-post still files — the fuller chunk response is drained", async () => {
    process.env.STATXPLORE_API_KEY = "test-key";
    const { fetchStub, posts } = echoFetch({ shortFirstPerSeries: true });
    vi.stubGlobal("fetch", fetchStub);
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-dwp-uc",
      log: (...args: unknown[]) => lines.push(args.join(" ")),
    });
    const streamed: unknown[] = [];
    await streamUcRows(
      { kind: "live" },
      {},
      async (batch: unknown[]) => {
        streamed.push(...batch);
      },
      { progress, nationalLsoaCodes: nationalCodes(), chunkSize: 1000 },
    );
    // 13 months (the retained window — no latest-filed
    // month exists under the stub, so monthsToFile returns
    // all 13) × the band-scale counts.
    expect(streamed).toHaveLength(13 * 35672 + 13 * 35671);
    expect(posts).toHaveLength(36 + 36 + 2);
    expect(lines.filter((l) => /short series pull re-posted \(BUG-387\)/.test(l))).toHaveLength(2);
    expect(lines.filter((l) => /short series pull recovered \(BUG-387\)/.test(l))).toHaveLength(2);
    expect(lines.some((l) => /re-post did not recover/.test(l))).toBe(false);
  }, 60_000);

  it("the chunked recode files through the streaming pull — golden areas present, band held", async () => {
    process.env.STATXPLORE_API_KEY = "test-key";
    const { fetchStub } = echoFetch();
    vi.stubGlobal("fetch", fetchStub);
    const streamed: UcRow[] = [];
    await streamUcRows(
      { kind: "live" },
      {},
      async (batch: UcRow[]) => {
        streamed.push(...batch);
      },
      { nationalLsoaCodes: nationalCodes(), chunkSize: 1000 },
    );
    // 13 months (the retained window, as above) × the
    // band-scale counts.
    expect(streamed).toHaveLength(13 * 35672 + 13 * 35671);
    const tally = createUcGoldenTally();
    for (const row of streamed) tally.offer(row);
    expect(tally.failures({ full: true })).toEqual([]);
    expect(streamed.some((r) => r.lsoaCode === "E01021395")).toBe(true);
    expect(streamed.some((r) => r.lsoaCode === "E01003511" && r.series === "uc_households")).toBe(
      false,
    );
  }, 60_000);
});

describe("BUG-465 — the summary never calls attempted months 'no new month'", () => {
  it("prints the attempted months when a series files 0 rows for them", () => {
    const stats = createRunStats();
    (stats as { noteAttempted: (series: string, months: string[]) => void }).noteAttempted(
      "uc_people",
      ["2026-06", "2026-07", "2026-08"],
    );
    const line = stats.summary(true);
    expect(line).toContain("uc_people: 0 areas for 2026-06, 2026-07, 2026-08 — none filed");
    expect(line).not.toContain("uc_people: 0 areas for no new month");
    // The households bit was never attempted, so it keeps
    // the healthy "no new month".
    expect(line).toContain("uc_households: 0 areas for no new month");
  });

  it("still prints 'no new month' for a healthy no-op — nothing attempted", () => {
    const stats = createRunStats();
    expect(stats.summary(true)).toContain("uc_people: 0 areas for no new month");
    expect(stats.summary(true)).toContain("uc_households: 0 areas for no new month");
  });
});

// The Households gap is still honoured by the chunked
// pull: the gap code is never named for that series.
describe("BUG-465 — the Households gap survives the chunked recode", () => {
  it("the gap code is filtered from the Households chunks, never the People chunks", async () => {
    process.env.STATXPLORE_API_KEY = "test-key";
    const { fetchStub, posts } = echoFetch();
    vi.stubGlobal("fetch", fetchStub);
    const codes = nationalCodes();
    const discovery = await fetchDiscovery(
      HOUSEHOLDS,
      fixtureRoutes(DWP_FIXTURE_DIR, HOUSEHOLDS, readFixture("uc-households-table.json")),
    );
    const rows: UcRow[] = [];
    await pullNationalSeries(HOUSEHOLDS, {
      months: ["2026-04"],
      nationalLsoaCodes: codes,
      chunkSize: 1000,
      discovery,
      fetchOpts: { delaysMs: [] },
      onChunk: (json: unknown) => {
        rows.push(...(parseTableResponse(json as never, HOUSEHOLDS, discovery) as UcRow[]));
      },
    });
    expect(rows).toHaveLength(35671);
    expect(rows.some((r: UcRow) => r.lsoaCode === "E01003511")).toBe(false);
    const named = posts.flatMap((p) =>
      (p.body.recodes[p.body.dimensions[1][0]]?.map ?? []).map(
        (g: string[]) => /[EW]01\d{6}/.exec(g[0])?.[0],
      ),
    );
    expect(named).not.toContain("E01003511");
    expect(HOUSEHOLDS_MISSING_LSOAS).toEqual(["E01003511"]);
  }, 60_000);
});
