import type { Pool } from "pg";
import { beforeEach, describe, expect, it } from "vitest";

import type { LoadedAddressParts } from "../lib/address";
import { setEntryLogSink } from "../lib/server/entry-log";
import { type StreetQueryable } from "../lib/server/streets";
import {
  createBoundedSuggestionSource,
  createSuggestionSource,
  suggestionsFor,
  type PlaceSuggestion,
  type StreetSuggestion,
  type SuggestionSource,
} from "../lib/server/suggestions";

// BUG-477 + BUG-478 (11 Dec 2026, founder-reported,
// live screenshots): every text keystroke cost ~3 s
// on the server and the Places group never served,
// and "23 birkdale rise , CM32J" never offered the
// home at 23 Birkdale Rise, CM3 2JT until the final
// "T" was typed.
//
// The fixes, pinned here at the read-model seam
// (the live re-measurement after deploy is the
// close-out proof; these tests pin the mechanisms):
//   (1) the Places county set is filed, not scanned —
//       one filed-table read per pool per process, and
//       the register scan never runs in the suggest
//       path at all (BUG-480);
//   (2) the street-pair properties read is its own
//       query + LIMIT, separate from the
//       district-prefix read, so a served street's
//       homes are never crowded out by the district;
//   (3) the typed-word filter rides in the SQL, so a
//       district-wide read returns only homes the
//       words can name;
//   (4) the Postcodes, Streets and Places groups run
//       concurrently instead of sequential awaits.
// Fix (5) — the client skips its one retry on a 500
// with an empty answer — is pinned in
// tests/suggest-client.test.ts, at the coordinator
// seam.

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  setEntryLogSink((line) => lines.push(line));
});

// ---- Fix 1: the county cache is keyed by the pool ----

interface RecordedQuery {
  text: string;
  params?: readonly unknown[];
}

function createFakePool() {
  const clientQueries: RecordedQuery[] = [];
  const poolQueries: RecordedQuery[] = [];
  let releaseCount = 0;
  const pool = {
    connect: () => {
      // A FRESH client per request — the production
      // shape, and the BUG-477 mechanism: the suggest
      // route rebuilds its handle per request, so a
      // cache keyed by the handle re-scans every time.
      const client = {
        query: (text: string, params?: readonly unknown[]) => {
          clientQueries.push({ text, params });
          if (text === "SELECT pg_backend_pid() AS pid") {
            return Promise.resolve({ rows: [{ pid: 4242 }] });
          }
          return Promise.resolve({ rows: [] });
        },
        release: () => {
          releaseCount += 1;
        },
      };
      return Promise.resolve(client);
    },
    query: (text: string, params?: readonly unknown[]) => {
      poolQueries.push({ text, params });
      return Promise.resolve({ rows: [] });
    },
  };
  return {
    pool: pool as unknown as Pool,
    clientQueries,
    poolQueries,
    releaseCount: () => releaseCount,
  };
}

const COUNTY_SQL = "SELECT county FROM filed_counties ORDER BY county";

// BUG-480: the register scan this replaced — the
// suggest path must never issue it again.
const OLD_COUNTY_SQL = "SELECT DISTINCT county FROM price_paid WHERE county IS NOT NULL";

describe("BUG-477 fix 1 — the county read runs once per pool, not once per keystroke", () => {
  it("two bounded sources from the same pool share one county scan", async () => {
    const fake = createFakePool();
    const first = await createBoundedSuggestionSource(fake.pool);
    await first.source.placesByPrefix(["CHELMSFORD"], 5);
    await first.close();
    const second = await createBoundedSuggestionSource(fake.pool);
    await second.source.placesByPrefix(["CHELMSFORD"], 5);
    await second.close();
    // Two requests, two fresh handles — the old
    // per-handle key ran the 6,667 ms register scan
    // twice. Keyed by the pool it runs once.
    expect(fake.clientQueries.filter((q) => q.text === COUNTY_SQL)).toHaveLength(1);
  });

  it("two different pools each run their own scan — the key is the pool, not a global", async () => {
    const one = createFakePool();
    const two = createFakePool();
    const first = await createBoundedSuggestionSource(one.pool);
    await first.source.placesByPrefix(["CHELMSFORD"], 5);
    await first.close();
    const second = await createBoundedSuggestionSource(two.pool);
    await second.source.placesByPrefix(["CHELMSFORD"], 5);
    await second.close();
    expect(one.clientQueries.filter((q) => q.text === COUNTY_SQL)).toHaveLength(1);
    expect(two.clientQueries.filter((q) => q.text === COUNTY_SQL)).toHaveLength(1);
  });
});

// ---- BUG-480: the register scan never runs in the suggest path ----

describe("BUG-480 — the county set is filed, never scanned", () => {
  it("a full text search reads the filed table and never issues the DISTINCT register scan", async () => {
    const db = new FakeSearchDb();
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    await suggestionsFor("tri", source, "b480");
    // The scan this fix removes: 6,667 ms over the
    // 31.7M-row register, cancelled at the 3 s
    // statement timeout on every keystroke.
    expect(db.queries.filter((q) => q.text === OLD_COUNTY_SQL)).toHaveLength(0);
    // The filed-table read replaced it — the Places
    // tiers ran (exact, then fuzzy on no match), so
    // the read happened at least once.
    expect(db.queries.filter((q) => q.text === COUNTY_SQL).length).toBeGreaterThan(0);
  });

  it("the BUG-478 query reads the filed table too — the Places tier no longer burns the timeout", async () => {
    const db = new FakeSearchDb();
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    await suggestionsFor("23 birkdale rise , CM32J", source, "b480b");
    expect(db.queries.filter((q) => q.text === OLD_COUNTY_SQL)).toHaveLength(0);
    expect(db.queries.filter((q) => q.text === COUNTY_SQL).length).toBeGreaterThan(0);
  });
});

// ---- Fixes 2 + 3: the properties read, against the real
// read model over a capturing fake database ----

// The BUG-478 world: the CM3 district's alphabetically
// first homes fill the district-prefix window, and the
// CM3 2JT home sits 3,569 rows past it — so a single
// combined read ordered by postcode never returns it.
const TARGET_HOME: LoadedAddressParts = {
  postcode: "CM3 2JT",
  paon: "23",
  saon: null,
  street: "BIRKDALE RISE",
  locality: null,
  town: "CHELMSFORD",
};

function fillerHomes(count: number): LoadedAddressParts[] {
  return Array.from({ length: count }, (_, i) => ({
    postcode: "CM3 1AA",
    paon: String(i + 1),
    saon: null,
    street: "NEW ROAD",
    locality: null,
    town: "CHELMSFORD",
  }));
}

class FakeSearchDb {
  queries: RecordedQuery[] = [];
  // The cold-buffer shape: the district-wide read
  // trips the statement timeout; the pair read does
  // not. Set failAllProperties to fail every
  // properties read instead.
  failPrefixReads = false;
  failAllProperties = false;

  async query(text: string, params: readonly unknown[] = []) {
    this.queries.push({ text, params });
    if (text === COUNTY_SQL) return { rows: [] };
    if (text.includes("FROM postcode_cache")) {
      return { rows: [{ postcode: "CM3 1AA" }, { postcode: "CM3 2JT" }] };
    }
    if (text.includes("FROM picking_streets")) {
      return {
        rows: [
          {
            street_norm: "BIRKDALE RISE",
            street_display: "BIRKDALE RISE",
            town: "CHELMSFORD",
            town_norm: "CHELMSFORD",
            postcodes: ["CM3 2JT"],
            homes: 5,
          },
        ],
      };
    }
    if (text.includes("FROM picking_places")) return { rows: [] };
    if (text.includes("FROM price_paid") || text.includes("FROM picking_index")) {
      if (this.failAllProperties) {
        throw new Error("canceling statement due to statement timeout");
      }
      // The properties branches: the district-prefix
      // read (postcode LIKE) returns the district's
      // first 2,000 homes — never the target — while
      // the street-pair read (postcode =) returns it.
      const isPair = text.includes("JOIN (VALUES");
      if (!isPair && this.failPrefixReads) {
        throw new Error("canceling statement due to statement timeout");
      }
      const rows = isPair ? [TARGET_HOME] : fillerHomes(2000);
      return { rows };
    }
    if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") return { rows: [] };
    if (text.startsWith("SELECT set_limit")) return { rows: [] };
    throw new Error(`FakeSearchDb: unhandled SQL: ${text}`);
  }

  connect() {
    return Promise.resolve({
      query: (text: string, params?: readonly unknown[]) => this.query(text, params),
      release: () => undefined,
    });
  }
}

function propertiesQueries(db: FakeSearchDb) {
  return db.queries.filter(
    (q) => q.text.includes("FROM price_paid") || q.text.includes("FROM picking_index"),
  );
}

describe("BUG-477 fixes 2 + 3 — the street-pair read and the SQL word filter", () => {
  it("propertiesMatching runs the prefix and pair branches as separate reads, each with its own LIMIT and the word filter", async () => {
    const db = new FakeSearchDb();
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    const rows = await source.propertiesMatching(
      {
        postcodePrefix: "CM3",
        streetPostcodes: [{ streetNorm: "BIRKDALE RISE", postcode: "CM3 2JT" }],
        words: ["23", "BIRKDALE", "RISE"],
      },
      2000,
    );
    const queries = propertiesQueries(db);
    // Two branches × two tables: the pair read is no
    // longer OR'd into the prefix read's window.
    expect(queries).toHaveLength(4);
    for (const query of queries) {
      // Each branch carries its own LIMIT, and the
      // typed words ride in the SQL as whole-token
      // LIKE parameters.
      expect(query.params?.[query.params.length - 1]).toBe(2000);
      expect(query.params).toContain("% 23 %");
      expect(query.params).toContain("% BIRKDALE %");
      expect(query.params).toContain("% RISE %");
    }
    const prefixQueries = queries.filter((q) => q.text.includes("postcode LIKE $1"));
    const pairQueries = queries.filter((q) => q.text.includes("JOIN (VALUES"));
    expect(prefixQueries).toHaveLength(2);
    expect(pairQueries).toHaveLength(2);
    // The pair branch's rows survive the merge — the
    // target home is in the candidate set.
    expect(rows).toContainEqual(expect.objectContaining({ postcode: "CM3 2JT", paon: "23" }));
  });

  it("BUG-491: the pair branch joins the pairs list (no OR arms), so the planner can answer it index-only", async () => {
    const db = new FakeSearchDb();
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    const rows = await source.propertiesMatching(
      {
        postcodePrefix: "CM3",
        streetPostcodes: [
          { streetNorm: "BIRKDALE RISE", postcode: "CM3 2JT" },
          // The same pair twice: a row matching two
          // pairs rows would serve twice on the
          // picking_index side, which carries no
          // DISTINCT — the read dedupes its pairs.
          { streetNorm: "BIRKDALE RISE", postcode: "CM3 2JT" },
        ],
        words: ["23", "BIRKDALE", "RISE"],
      },
      2000,
    );
    const queries = propertiesQueries(db);
    const pairQueries = queries.filter((q) => q.text.includes("JOIN (VALUES"));
    expect(pairQueries).toHaveLength(2);
    for (const query of pairQueries) {
      // The join, not 15 OR arms: the planner answers
      // each pair from the pairs expression index
      // (migration 0056) index-only. OR arms force a
      // BitmapOr → Bitmap Heap Scan — there is no
      // index-only bitmap scan — so a cold read fetched
      // ~860 scattered heap pages.
      expect(query.text).toContain("JOIN (VALUES ($1, $2)) AS pairs(pc, sn)");
      expect(query.text).toContain(
        "ON postcode = pairs.pc AND btrim(regexp_replace(regexp_replace(upper(street), '[^A-Z0-9]+', ' ', 'g'), ' +', ' ', 'g')) = pairs.sn",
      );
      expect(query.text).not.toContain(" OR ");
      // The duplicate pair is deduped: one VALUES row.
      expect(query.text.match(/\(\$\d+, \$\d+\)/g)).toHaveLength(1);
    }
    expect(rows).toContainEqual(expect.objectContaining({ postcode: "CM3 2JT", paon: "23" }));
  });

  it("BUG-478: '23 birkdale rise , CM32J' serves the home at 23 Birkdale Rise, CM3 2JT", async () => {
    const db = new FakeSearchDb();
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    const result = await suggestionsFor("23 birkdale rise , CM32J", source, "b478");
    const properties = result.groups.find((group) => group.label === "Properties");
    expect(properties).toBeDefined();
    expect(properties!.items.map((item) => item.label)).toContain(
      "23 Birkdale Rise, Chelmsford, CM3 2JT",
    );
    // The district-prefix read alone would have
    // buried it: 2,000 filler homes, none of them the
    // target — the pair branch is what serves it.
    expect(propertiesQueries(db).filter((q) => q.text.includes("JOIN (VALUES"))).toHaveLength(2);
    // The county scan ran once for the whole request,
    // across the exact and fuzzy place tiers.
    expect(db.queries.filter((q) => q.text === COUNTY_SQL)).toHaveLength(1);
    expect(lines.find((line) => line.includes("event=suggestions.served"))).toContain("homes=1");
  });

  it("a timed-out district read does not take the street-pair rows down with it (cold buffers)", async () => {
    // Live, the CM3 prefix branch with the word
    // filter took 5,514 ms cold — over the 3 s
    // statement timeout — while the pair branch took
    // 0.78 ms. The pair rows must still serve.
    const db = new FakeSearchDb();
    db.failPrefixReads = true;
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    const result = await suggestionsFor("23 birkdale rise , CM32J", source, "b478c");
    const properties = result.groups.find((group) => group.label === "Properties");
    expect(properties).toBeDefined();
    expect(properties!.items.map((item) => item.label)).toContain(
      "23 Birkdale Rise, Chelmsford, CM3 2JT",
    );
  });

  it("propertiesMatching fails outright only when every read failed and no rows were collected", async () => {
    const db = new FakeSearchDb();
    db.failAllProperties = true;
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    await expect(
      source.propertiesMatching(
        {
          postcodePrefix: "CM3",
          streetPostcodes: [{ streetNorm: "BIRKDALE RISE", postcode: "CM3 2JT" }],
          words: ["23", "BIRKDALE", "RISE"],
        },
        2000,
      ),
    ).rejects.toThrow("properties-read-failed");
  });

  it("a bare district prefix still serves its first homes — the word filter only narrows when words were typed", async () => {
    const db = new FakeSearchDb();
    const source = createSuggestionSource(db as unknown as StreetQueryable);
    const result = await suggestionsFor("CM3", source, "b478b");
    // No street words, so no street pairs: the
    // prefix branch alone serves, unfiltered.
    const properties = result.groups.find((group) => group.label === "Properties");
    expect(properties).toBeDefined();
    expect(properties!.items).toHaveLength(5);
    expect(propertiesQueries(db)).toHaveLength(2);
  });
});

// ---- Fix 4: the fragment groups run concurrently ----

describe("BUG-477 fix 4 — Postcodes, Streets and Places start together", () => {
  it("all three independent groups are issued before any of them resolves", async () => {
    const started = { postcodes: false, streets: false, places: false };
    let resolvePostcodes!: (value: string[]) => void;
    let resolveStreets!: (value: StreetSuggestion[]) => void;
    let resolvePlaces!: (value: PlaceSuggestion[]) => void;
    const source: SuggestionSource = {
      postcodesByPrefix: () => {
        started.postcodes = true;
        return new Promise((resolve) => {
          resolvePostcodes = resolve;
        });
      },
      addressesInPostcode: async () => [],
      streetsByPrefix: () => {
        started.streets = true;
        return new Promise((resolve) => {
          resolveStreets = resolve;
        });
      },
      streetsByFuzzy: async () => [],
      propertiesMatching: async () => [],
      placesByPrefix: () => {
        started.places = true;
        return new Promise((resolve) => {
          resolvePlaces = resolve;
        });
      },
      placesByFuzzy: async () => [],
      placeDistricts: async () => [],
    };
    const pending = suggestionsFor("Chelmsford CM3", source, "conc1");
    // No await yet: a sequential implementation would
    // have issued only the Postcodes read by now. All
    // three issued proves they run concurrently.
    expect(started).toEqual({ postcodes: true, streets: true, places: true });
    resolvePostcodes(["CM3 2JT"]);
    resolveStreets([
      { street: "CHELMSFORD ROAD", town: "CHELMSFORD", postcodes: ["CM3 2JT"], homes: 2 },
    ]);
    resolvePlaces([{ place: "CHELMSFORD", districts: ["CM1", "CM2", "CM3"] }]);
    const result = await pending;
    expect(result.groups.map((group) => group.label)).toEqual(["Postcodes", "Streets", "Places"]);
  });
});
