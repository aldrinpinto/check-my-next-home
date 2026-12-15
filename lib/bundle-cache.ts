import type { AddressQueryable, AddressResolution } from "./address";
import {
  buildAreaBundle,
  createAreaSource,
  type AreaBundle,
  type AreaBundleOptions,
  type AreaDataSource,
} from "./area-bundle";
import {
  buildShortBundle,
  projectShortFloodLiveWarnings,
  type ShortBundle,
  type ShortBundleInput,
} from "./short-bundle";
import { COMPANY_OWNERSHIP_ENABLED, INDUSTRIAL_SITES_ENABLED } from "./site";
import { londonPlanningEnabled as londonPlanningEnabledDefault } from "./server/hybrid";
import {
  buildCrimeBundle,
  createCrimeSource,
  crimeStaleLineForWindow,
  type CrimeBundle,
  type CrimeBundleOptions,
  type CrimeDataSource,
} from "./crime";
import {
  buildFloodBundle,
  composeFloodLiveWarnings,
  createFloodSource,
  createFloodWarningSource,
  nationOf,
  startFloodBuild,
  type FloodBuild,
  type FloodBundle,
  type FloodBundleOptions,
  type FloodDataSource,
  type FloodLayerProgress,
  type FloodProgressLayer,
} from "./flood";
import {
  buildNearbyBundle,
  createNearbySource,
  LIST_SIZE,
  type NearbyBundle,
  type NearbyBundleOptions,
  type NearbyDataSource,
} from "./nearby";

// The bundle cache (plan step M6.8, decision D29).
//
// A repeat check of the same home should not recompute what
// has already been computed from the same filed data. This
// module wraps four of the five bundle builders — crime,
// flood, nearby and the area bundle — with a database cache
// (migration 0020's bundle_cache table, owned by the brain
// alone; no loader reads or writes it), and a fifth entry,
// the short bundle (BUG-180), which is a pure derivation
// of the five and caches beside them under the same rules.
// Sold prices is deliberately NOT cached: its warm read is
// one indexed query plus an in-memory median, and its one
// real cost, the cold load, is already paid once per
// postcode by design.
//
// The rules the cache lives under:
//
//   - A miss is exactly today. The cache wraps the builders;
//     it never replaces them. Absent entry, moved version,
//     corrupt or shape-disagreeing entry, missing cache
//     table — every failure path lands on the existing
//     builder and its existing sources, unchanged, and a
//     failed cache write never fails the check.
//   - Invalidation is a per-brain VERSION VECTOR, never a
//     TTL. Each entry stores the last-success stamps (from
//     loader_run_items) of the loader items its brain's
//     answer depends on, plus the filed GUARD COUNTS for the
//     filings that can move no stamp: the hand-run operator
//     jobs (noise, priority habitats — loader_run_items is
//     written by the runner only, so a hand-run first filing
//     may move no stamp, and a cached not-filed state must
//     not survive the filing that ends it) and the
//     brain-invoked cold loads, whose artefacts are guarded
//     by content hash. A read recomputes the current vector
//     and compares: any difference is a miss. A TTL could
//     serve a superseded edition as current; the version
//     rule cannot (D9). The vector's reads are independent,
//     so they run concurrently (BUG-505 FIX 3): the
//     sequential sum was ~2 s per check on flood and ~2 s
//     on area; concurrent, the wall-clock is the slowest
//     single read. The counts themselves are unchanged —
//     replacing them with planner estimates (reltuples)
//     would miss a same-count re-filing and a swapped
//     table that has never been analyzed, and the stamps
//     alone cannot see a hand-run filing, so no guard is
//     droppable: every loader has a direct npm entry
//     point that bypasses the runner and moves no stamp.
//     The only detection the counts cannot give is a
//     same-count content change from a hand run (the
//     named residual the flood and tribunal comments
//     carry); the timed runner's stamp closes it on the
//     primary path.
//   - The key is (postcode, brain, rung, home key). The rung
//     is part of the key, so a rung-1 entry can never serve
//     a rung-2 reader address-level facts; the home key
//     carries the resolved home at rung 1 and the narrowing
//     at rung 2. The postcode-point brains (crime, flood,
//     nearby) have no home dimension and file under the
//     empty home key — except nearby's school-list depth
//     (BUG-181): the report serves five schools where the
//     results page serves three, so the depth rides the
//     home key too ("" for the results depth, the depth
//     itself for any other). Rungs 3 and 4 are never cached — they
//     are constant named states. The resolution itself is
//     never cached: re-deriving it is what makes a directory
//     re-file safe, and the directory's serving fields ride
//     in every version's guards, so a moved point or a
//     changed area code busts every entry for the postcode.
//   - Crime's stale line is never stored. It is the one
//     now-dependent served element in the brain — it flips
//     on a calendar boundary with no data change — so the
//     entry stores the bundle with the line stripped, and
//     the line is recomputed at serve from the cached
//     window end (crimeStaleLineForWindow).
//   - Flood's live-warnings block is never stored either
//     (M6.22, decision D42) — it is not even derivable from
//     stored fields: the entry stores the filed answer with
//     the block stripped to null, and every serve composes
//     the block fresh from the Environment Agency's live
//     feed through the same onServe hook, so a cached
//     bundle can neither freeze a warning nor hide one.
//   - Writes SKIP any bundle carrying a load-failure state:
//     a crime bundle in its not-filed state, and an area
//     bundle whose EPC section is not-filed (the state a
//     failed cold load leaves behind). Those states are
//     retries in disguise — the lift lives inside the
//     builder, which a cache hit never calls — so freezing
//     one could hold a postcode in a failed state until an
//     unrelated filing moved a stamp. The stable not-filed
//     states whose filings move a guard count (flood's
//     per-layer, noise, priority habitats, solar) cache
//     safely under the same version discipline as facts.
//   - The short bundle (M6.7) gets no entries of its own:
//     it is a pure derivation over the full bundles, derived
//     on read from whichever bundles are warm.
//   - The area bundle's shape contract includes the
//     company-ownership key's PRESENCE (M6.13): the section
//     exists only while its flag is on, so an entry written
//     before a flip lacks the key and one written after a
//     flip back carries it. Either disagreement with the
//     current flag position degrades to a recompute — the
//     flip can never silently serve a bundle shaped for
//     the other position. The company's filed counts and
//     loader stamp ride in the area version vector from
//     this step on, flag off included, so the section's
//     own not-filed state caches safely: the first filing
//     moves the counts and busts the entry, whoever ran it.
//     From M6.16 the contract also requires the
//     building-safety key's presence: the section is
//     unconditional, so an entry written before the step
//     lacks the key and degrades to a recompute — a
//     pre-step entry never serves sectionless.
//   - From M6.21 the same presence rule covers the
//     constraints section's brownfield and built-up-area
//     sub-blocks, the heritage section's four new layers
//     and every served EPC certificate's improvements key;
//     the area vector carries the two new loaders' stamps
//     (brownfield quarterly, built-up areas static) PLUS a
//     filed-count guard for brownfield_sites, whose npm
//     entry point bypasses the runner exactly as the
//     tribunal loader's does. The new heritage layers and
//     built-up areas file into planning_layers through
//     loaders already in the vector (heritage) or carrying
//     their own stamp (built-up areas); EPC measures ride
//     the EPC artefact's content hash, unchanged.
//   - From M6.17 the same presence rule covers the
//     broadband and mobile keys, and the area vector
//     carries both Ofcom loaders' stamps PLUS content
//     hashes of the broadband and mobile answer keys:
//     both loaders are directly runnable outside the
//     runner (npm run load:broadband / load:mobile, and
//     the --file route a founder-downloaded release
//     takes) and file into postcode_cache.answers moving
//     no stamp — the operator trap in its exact shape, so
//     a hand-run re-filing busts the entry on the hash
//     alone.
//   - London planning (D14, Phase 1): the filed
//     table's count rides the area vector (a hand-run
//     filing moves no stamp, and the first filing busts
//     a cached not-filed section), the loader's stamp
//     rides it too, and the kill switch's position rides
//     the version beside the guards (versionExtra): a
//     flip busts the entry in either direction, so a
//     London home never keeps a handed-off bundle after
//     the flag flips on, and a filed bundle never
//     survives the flag flipping off. The short bundle
//     carries the same flag value — it derives from the
//     area bundle, so its own entry must bust too.

export type CacheBrain = "crime" | "flood" | "nearby" | "area" | "short";

// The loader items each cached brain's answer depends on —
// the stamps half of the version vector. Pinned by test
// against LOADER_SCHEDULE (loaders/run-loaders.mjs): renaming
// a loader item fails the test loudly instead of silently
// un-invalidating a brain. The area list follows the reads
// createAreaSource actually makes: the planning-layer loaders
// (areas, green belt, heritage for listed buildings and
// monuments, nature designations, priority habitats), the
// EPC artefact (load-epc, including the runner's per-postcode
// re-files), council tax, Census and its LSOA bases, IMD,
// air, noise, the two benefits loaders, the PVGIS grid,
// company ownership (M6.13 — its tables are read only behind
// the flag, but the stamp guards the cached bundle's shape
// in either flag position), the tribunal building-safety
// decisions (M6.16 — the timed quarterly pass moves the
// stamp; the loader's direct entry point moves no stamp,
// so its filed count rides in the guards as well) and the
// two Ofcom loaders (M6.17 — STATIC class; their direct
// entry points move no stamp, so the answers they file
// ride in the guards as content hashes).
export const BRAIN_DEPENDENCIES: Record<CacheBrain, readonly string[]> = {
  crime: ["load-postcodes", "load-crime"],
  flood: [
    "load-postcodes",
    "load-flood-zones",
    "load-flood-rivers-sea",
    "load-flood-surface-water",
    "load-flood-defences",
    "load-flood-rivers-sea-climate",
    "load-flood-surface-water-climate",
    "load-streets",
  ],
  nearby: [
    "load-postcodes",
    "load-schools",
    "load-health",
    "load-transport",
    "load-nurseries",
    "load-osm-places",
    "load-os-greenspace",
    "load-ev-chargers",
    // load-pollution-inventory files the industrial sites
    // (M6.32): the nearby bundle's industrialSites block
    // reads them, so a filing — the first one above all —
    // is a nearby-version change. The loader is a runner
    // class, so its stamp moves on every filing run and
    // GUARDS.nearby needs no count for it.
    "load-pollution-inventory",
    // load-school-destinations files the destinations
    // rows the secondary places' blocks read (M6.34): a
    // filing — the first one above all — is a
    // nearby-version change.
    "load-school-destinations",
  ],
  area: [
    "load-postcodes",
    "load-planning-areas",
    "load-green-belt",
    "load-heritage",
    "load-brownfield",
    // The organisation bridge (BUG-506, M12.10(b)): the
    // brownfield and Article 4 gates answer from it, so a
    // bridge filing — the first one above all — is an
    // area-version change, and a cached not-published
    // section never survives the filing that ends it.
    "load-organisation-bridge",
    "load-built-up-areas",
    "load-aqma",
    "load-charging-zones",
    "load-nature-designations",
    "load-priority-habitats",
    "load-epc",
    "load-council-tax",
    "load-census",
    "load-lsoa-bases",
    "load-imd",
    "load-air-quality",
    "load-noise",
    "load-claimant-count",
    "load-dwp-uc",
    "load-pvgis",
    "load-company-ownership",
    "load-tribunal-building-safety",
    "load-broadband",
    "load-mobile",
    // London planning (D14, Phase 1): the filed table is
    // read only behind the kill switch, but the stamp
    // guards the cached bundle's shape in either flag
    // position — the company-ownership pattern.
    "load-planning-london",
  ],
  // BUG-180: the short bundle is a derivation of the five
  // bundles, so its version is the union of the four
  // cached brains' items plus the sold-prices loader —
  // the sold bundle is a short input with no cache of
  // its own, and a sold-prices filing must bust a stored
  // short the same way a filing of any other input does.
  short: [
    "load-postcodes",
    "load-crime",
    "load-flood-zones",
    "load-flood-rivers-sea",
    "load-flood-surface-water",
    "load-flood-defences",
    "load-flood-rivers-sea-climate",
    "load-flood-surface-water-climate",
    "load-streets",
    "load-schools",
    "load-health",
    "load-transport",
    "load-nurseries",
    "load-osm-places",
    "load-os-greenspace",
    "load-ev-chargers",
    "load-pollution-inventory",
    "load-school-destinations",
    "load-planning-areas",
    "load-green-belt",
    "load-heritage",
    "load-brownfield",
    // The organisation bridge (BUG-506, M12.10(b)): the
    // short bundle derives from the area bundle, so a
    // bridge filing busts a stored short the same way.
    "load-organisation-bridge",
    "load-built-up-areas",
    "load-aqma",
    "load-charging-zones",
    "load-nature-designations",
    "load-priority-habitats",
    "load-epc",
    "load-council-tax",
    "load-census",
    "load-lsoa-bases",
    "load-imd",
    "load-air-quality",
    "load-noise",
    "load-claimant-count",
    "load-dwp-uc",
    "load-pvgis",
    "load-company-ownership",
    "load-tribunal-building-safety",
    "load-broadband",
    "load-mobile",
    "load-planning-london",
    "load-sold-prices",
  ],
};

// ------------------------------------------------------------------
// The version vector
// ------------------------------------------------------------------

export interface BundleVersion {
  // Loader item -> the ISO instant its last successful runner
  // item finished, or null when it has never succeeded.
  stamps: Record<string, string | null>;
  // The filed guard counts and content hashes (see the guard
  // readers below), keyed by guard name.
  guards: Record<string, number | string | null>;
}

// Canonical serialisation for version comparison: JSONB does
// not preserve key order, so both sides are compared through
// a key-sorted form.
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

function versionsEqual(a: BundleVersion, b: BundleVersion): boolean {
  return canonical(a) === canonical(b);
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function readStamps(
  db: AddressQueryable,
  items: readonly string[],
): Promise<Record<string, string | null>> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (item) item, finished_at
     FROM loader_run_items
     WHERE item = ANY($1) AND status = 'succeeded' AND finished_at IS NOT NULL
     ORDER BY item, finished_at DESC`,
    [items],
  );
  const latest = new Map(rows.map((row) => [row.item as string, toIso(row.finished_at)]));
  const stamps: Record<string, string | null> = {};
  for (const item of items) stamps[item] = latest.get(item) ?? null;
  return stamps;
}

// The directory's serving fields, taken from the freshly
// derived resolution itself — no extra read. A directory
// re-file that moves the point or changes the council or
// area codes changes this string and busts every entry.
function directoryGuard(resolution: Rung12Resolution): string {
  const d = resolution.directory;
  return [d.latitude, d.longitude, d.council ?? "", d.lsoaCode ?? "", d.msoaCode ?? ""].join("|");
}

// The content hash of one artefact inside postcode_cache's
// answers — the guard for the writes that happen outside the
// runner (brain-invoked cold loads, a loader run by hand).
// Null when the postcode or the artefact is absent.
async function artefactHash(
  db: AddressQueryable,
  postcode: string,
  key: "crime" | "epc" | "broadband" | "mobile",
): Promise<string | null> {
  const { rows } = await db.query(
    "SELECT md5((answers -> $2)::text) AS h FROM postcode_cache WHERE postcode = $1",
    [postcode, key],
  );
  return (rows[0]?.h as string | null) ?? null;
}

async function countOf(
  db: AddressQueryable,
  sql: string,
  params: readonly unknown[] = [],
): Promise<number> {
  const { rows } = await db.query(sql, params);
  return Number(rows[0]?.n ?? 0);
}

// The guards half of the version vector, per brain: the
// filed counts and content hashes whose movement can change
// the brain's answer without moving a runner stamp.
const GUARDS: Record<
  CacheBrain,
  (db: AddressQueryable, resolution: Rung12Resolution) => Promise<BundleVersion["guards"]>
> = {
  async crime(db, resolution) {
    const postcode = resolution.directory.postcode;
    return {
      directory: directoryGuard(resolution),
      crimeArtefact: await artefactHash(db, postcode, "crime"),
    };
  },

  async flood(db, resolution) {
    // The guard reads are independent, so they run concurrently
    // (BUG-505 FIX 3): the sequential sum was ~2 s per check on
    // flood and ~2 s on area; concurrent, the wall-clock is the
    // slowest single read. Every guard is unchanged — same
    // queries, same detection — only the concurrency changes.
    // A hand-run filing still busts the entry the moment its
    // count moves, exactly as before.
    const [floodRows, climateRows, floodDefences, streetLines] = await Promise.all([
      db.query("SELECT layer_type, count(*)::int AS n FROM flood_layers GROUP BY layer_type"),
      db.query(
        "SELECT layer_type, count(*)::int AS n FROM flood_climate_layers GROUP BY layer_type",
      ),
      countOf(db, "SELECT count(*)::int AS n FROM flood_defences"),
      countOf(db, "SELECT count(*)::int AS n FROM street_lines").catch(() => 0),
    ]);
    const byLayer = new Map(floodRows.rows.map((row) => [row.layer_type as string, Number(row.n)]));
    const byClimate = new Map(
      climateRows.rows.map((row) => [row.layer_type as string, Number(row.n)]),
    );
    return {
      directory: directoryGuard(resolution),
      // The per-layer filed counts the flood source itself
      // reads — a layer's first filing (0 -> N) busts the
      // cached per-layer not-filed state, whoever ran it.
      floodZone: byLayer.get("flood_zone") ?? 0,
      rofrs: byLayer.get("rofrs") ?? 0,
      rofsw: byLayer.get("rofsw") ?? 0,
      // The defences count (M6.27): the sibling block's
      // table rides the same guard, so its first filing
      // busts a cached not-filed block the same way.
      floodDefences,
      // The climate counts (M6.28): the scenario sources
      // file on their own quarterly cycle into their own
      // table, so each source's count rides the guard the
      // same way — a scenario re-filing busts the entry, a
      // first filing (0 -> N) busts a cached per-source
      // not-filed state, and the present-day counts above
      // keep their meaning untouched.
      rofrsCc: byClimate.get("rofrs_cc") ?? 0,
      rofswCc: byClimate.get("rofsw_cc") ?? 0,
      // The street-lines count (M8.3): the flood maps draw
      // over street_lines, filed by load-streets on its own
      // cycle, so the count rides the guard the same way —
      // the national street filing (0 -> N) busts every
      // cached no-picture bundle, and a street re-filing
      // busts the pictures drawn over the old lines. The
      // table exists from migration 0038; a database
      // predating it reads as zero rather than failing
      // the guard.
      streetLines,
    };
  },

  async nearby(db, resolution) {
    // Concurrent, as flood above (BUG-505 FIX 3): the three
    // counts are independent, and the sequential sum was the
    // cost. Same queries, same detection.
    const [schoolsFiled, destinationsFiled, osmPointsFiled] = await Promise.all([
      countOf(db, "SELECT count(*)::int AS n FROM schools"),
      countOf(db, "SELECT count(*)::int AS n FROM school_destinations"),
      countOf(db, "SELECT count(*)::int AS n FROM osm_points"),
    ]);
    return {
      directory: directoryGuard(resolution),
      // The schools count (M6.33, decision D64 ruling 9):
      // the schools loader is a runner class whose stamp
      // moves on runner runs, but schools is also the one
      // nearby filing an operator hand-runs
      // (`load:schools`), and a hand-run filing moves no
      // stamp — the filed count closes that hole, on the
      // M6.30 pattern. The count is over the whole filed
      // table: a re-filing rewrites the table wholesale,
      // so any movement in it can move a schools answer.
      schoolsFiled,
      // The destinations count (M6.34): the destinations
      // loader is a runner class whose stamp moves on
      // runner runs, but a first or corrective filing can
      // also be hand-run (`load:school-destinations`),
      // moving no stamp — the filed count closes that
      // hole, on the M6.30/M6.33 pattern. The count is
      // over the whole filed table: a filing swaps the
      // table wholesale, so any movement in it can move a
      // destinations block.
      destinationsFiled,
      // The OSM places count (BUG-344(d)): the OSM loader
      // is a runner class whose stamp moves on runner
      // runs, but a re-filing can also be hand-run
      // (`load:osm-places`), moving no stamp — the filed
      // count closes that hole, on the M6.33/M6.34
      // pattern. The count is over the whole filed table:
      // a filing swaps the table wholesale, so any
      // movement in it can move a nearby answer. Without
      // it a hand-run re-file — the BUG-239 name
      // correction, say — kept serving the stale cached
      // bundle indefinitely. (Named residual, the
      // tribunal decisions' own: a same-count content
      // change from a hand run moves neither stamp nor
      // count; the quarterly runner's stamp closes it on
      // the primary path.)
      osmPointsFiled,
    };
  },

  async area(db, resolution) {
    const postcode = resolution.directory.postcode;
    // Concurrent, as flood above (BUG-505 FIX 3): nineteen
    // independent reads ran sequentially (~2 s); concurrent,
    // the wall-clock is the slowest single read. Every guard
    // is unchanged — same queries, same detection. A hand-run
    // filing still busts the entry the moment its count moves.
    const [
      epcArtefact,
      noiseSummary,
      noiseForPostcode,
      priorityHabitats,
      aqmaFiled,
      chargingZonesFiled,
      chargingZonesGate,
      listedBuildings,
      brownfieldSites,
      organisationBridge,
      solarGrid,
      councilTaxCharges,
      companyTitlesCcod,
      companyTitlesOcod,
      companySnapshots,
      tribunalDecisions,
      broadbandArtefact,
      mobileArtefact,
      planningLondonFiled,
    ] = await Promise.all([
      artefactHash(db, postcode, "epc"),
      countOf(db, "SELECT count(*)::int AS n FROM noise_summary"),
      countOf(db, "SELECT count(*)::int AS n FROM noise_summary WHERE area_ref = $1", [postcode]),
      countOf(
        db,
        "SELECT count(*)::int AS n FROM planning_layers WHERE constraint_type = 'priority_habitat'",
      ),
      countOf(db, "SELECT count(*)::int AS n FROM planning_layers WHERE constraint_type = 'aqma'"),
      countOf(db, "SELECT count(*)::int AS n FROM charging_zones"),
      countOf(
        db,
        `SELECT ((SELECT count(*) FROM charging_zones) = 13
                 AND (SELECT min(loaded_at) FROM charging_zones) > now() - interval '120 days')::int AS n`,
      ),
      countOf(db, "SELECT count(*)::int AS n FROM listed_buildings"),
      countOf(db, "SELECT count(*)::int AS n FROM brownfield_sites"),
      countOf(db, "SELECT count(*)::int AS n FROM organisation_bridge"),
      countOf(db, "SELECT count(*)::int AS n FROM solar_grid"),
      countOf(db, "SELECT count(*)::int AS n FROM council_tax_charges"),
      countOf(db, "SELECT count(*)::int AS n FROM company_titles WHERE dataset = 'ccod'"),
      countOf(db, "SELECT count(*)::int AS n FROM company_titles WHERE dataset = 'ocod'"),
      countOf(db, "SELECT count(*)::int AS n FROM company_snapshots"),
      countOf(db, "SELECT count(*)::int AS n FROM tribunal_building_safety_decisions"),
      artefactHash(db, postcode, "broadband"),
      artefactHash(db, postcode, "mobile"),
      countOf(db, "SELECT count(*)::int AS n FROM planning_london_applications").catch(() => 0),
    ]);
    return {
      directory: directoryGuard(resolution),
      // The EPC artefact is rewritten by brain-invoked cold
      // loads, outside the runner: guard its content.
      epcArtefact,
      // The operator-job trap: noise and priority habitats
      // are hand-run (D19) and may move no runner stamp.
      noiseSummary,
      noiseForPostcode,
      priorityHabitats,
      // Air Quality Management Areas (M6.30): the same
      // planning_layers count-by-type guard — the loader's
      // npm entry point bypasses the runner, so a hand-run
      // quarterly re-filing (a revocation swap, say) moves
      // this count even when it moves no stamp, and a
      // cached not-filed block never survives the first
      // filing that ends it.
      aqmaFiled,
      // Charging zones (M6.31): the filed-scheme count,
      // and the completeness gate's own value computed
      // at guard time (all 13 register schemes filed and
      // the oldest filing no more than 120 days old) —
      // the gate can flip on the passage of time alone,
      // with no filing at all, so its value rides the
      // vector beside the count: a cached full outside
      // line never survives the day the set goes stale,
      // and a cached named-gap line never survives the
      // filing that completes the set.
      chargingZonesFiled,
      chargingZonesGate,
      listedBuildings,
      // Brownfield (M6.21): the loader's npm entry point
      // (npm run load:brownfield) bypasses the runner and
      // moves no stamp, so a hand-run re-filing is guarded
      // by the table's own count, like listed buildings
      // above. Built-up areas ride their loader's stamp
      // alone: the loader has no per-postcode entry point,
      // and its static re-file is an operator re-run
      // through the runner.
      brownfieldSites,
      // The organisation bridge (BUG-506, M12.10(b)): the
      // loader's npm entry point (npm run
      // load:organisation-bridge) bypasses the runner and
      // moves no stamp — the first filing wrote no
      // loader_run_items row — so a hand-run filing is
      // guarded by the table's own count, like brownfield
      // above. A cached not-published section never
      // survives the first filing that ends it.
      organisationBridge,
      solarGrid,
      // The council-tax spring pass is a yearly operator job
      // (D16): if it ever runs outside the runner, the
      // charges table's own count is the guard that moves.
      councilTaxCharges,
      // Company ownership (M6.13): the datasets re-file
      // monthly in full, so a re-filing that moves no stamp
      // — a hand-run pass — still moves these counts, per
      // dataset and for the snapshots; and a cached
      // not-filed section never survives the first filing
      // that ends it.
      companyTitlesCcod,
      companyTitlesOcod,
      companySnapshots,
      // Building safety (M6.16): the tribunal loader's
      // direct entry point (npm run
      // load:tribunal-building-safety) bypasses the runner
      // entirely and writes no loader_run_items row, so a
      // hand-run quarterly pass re-files the table while
      // moving no stamp — the operator trap in its exact
      // shape. The table's own count is the guard that
      // moves; a cached not-filed section never survives
      // the first filing that ends it. (Named residual,
      // the flood counts' own: a same-count content change
      // from a hand run moves neither stamp nor count; the
      // timed runner's stamp closes it on the primary
      // path.)
      tribunalDecisions,
      // Broadband and mobile (M6.17): both Ofcom loaders
      // file into postcode_cache.answers from entry
      // points that bypass the runner (their npm scripts
      // and the --file route), moving no stamp — the
      // operator trap in its exact shape. The filed
      // answers' content hashes are the guards that move:
      // a re-filed release busts the entry on the hash
      // alone, and a cached not-filed section never
      // survives the first filing that ends it.
      broadbandArtefact,
      mobileArtefact,
      // London planning (D14, Phase 1): the filed
      // table's own count — a hand-run filing moves no
      // runner stamp, so the count is the guard that
      // moves; a cached not-filed section never survives
      // the first filing that ends it. The table exists
      // from migration 0057; a database predating it
      // reads as zero rather than failing the guard.
      planningLondonFiled,
    };
  },
  // BUG-180: the short bundle is a derivation of the five
  // bundles, so its guards are the union of the four
  // cached brains' guards — the keys are distinct across
  // the brains except "directory", which is the same
  // value in each, so the merge loses nothing. The sold
  // bundle has no guard of its own (it is read straight
  // off the register). BUG-173 (run #36): a runner filing
  // moves the load-sold-prices stamp, which rides the
  // version — but a BRAIN-invoked per-postcode cold load
  // writes no runner stamp and files (for a no-sale
  // postcode) no rows, so it moves NOTHING here; a short
  // written from the cold-load degrade state would freeze
  // on it. That state is therefore never written at all
  // (see the cacheable predicate on buildShortBundleCached),
  // rather than guarded into the version.
  async short(db, resolution) {
    // Concurrent, as flood above (BUG-505 FIX 3): the four
    // brains' guards are independent, and the sequential sum
    // was the cost. Same guards, same detection.
    const [crime, flood, nearby, area] = await Promise.all([
      GUARDS.crime(db, resolution),
      GUARDS.flood(db, resolution),
      GUARDS.nearby(db, resolution),
      GUARDS.area(db, resolution),
    ]);
    return { ...crime, ...flood, ...nearby, ...area };
  },
};

// ------------------------------------------------------------------
// The store
// ------------------------------------------------------------------

export interface BundleCache {
  // The current version vector for a brain and resolution,
  // or null when the cache's own reads fail (missing tables,
  // a broken connection): the cache then steps aside and the
  // builders answer exactly as they do today.
  versionFor(brain: CacheBrain, resolution: Rung12Resolution): Promise<BundleVersion | null>;
  readEntry(
    postcode: string,
    brain: CacheBrain,
    rung: number,
    homeKey: string,
  ): Promise<{ version: BundleVersion; bundle: unknown } | null>;
  // Best-effort by design: a failed write never surfaces.
  writeEntry(
    postcode: string,
    brain: CacheBrain,
    rung: number,
    homeKey: string,
    version: BundleVersion,
    bundle: unknown,
  ): Promise<void>;
}

export function createBundleCache(db: AddressQueryable): BundleCache {
  return {
    async versionFor(brain, resolution) {
      try {
        // The stamp read and the guard read are independent,
        // so they run concurrently (BUG-505 FIX 3); either
        // one failing still steps the cache aside, exactly
        // as before.
        const [stamps, guards] = await Promise.all([
          readStamps(db, BRAIN_DEPENDENCIES[brain]),
          GUARDS[brain](db, resolution),
        ]);
        return { stamps, guards };
      } catch {
        return null;
      }
    },

    async readEntry(postcode, brain, rung, homeKey) {
      try {
        const { rows } = await db.query(
          "SELECT version, bundle FROM bundle_cache WHERE postcode = $1 AND brain = $2 AND rung = $3 AND home_key = $4",
          [postcode, brain, rung, homeKey],
        );
        const row = rows[0];
        if (!row) return null;
        return { version: row.version as BundleVersion, bundle: row.bundle };
      } catch {
        return null;
      }
    },

    async writeEntry(postcode, brain, rung, homeKey, version, bundle) {
      try {
        await db.query(
          `INSERT INTO bundle_cache (postcode, brain, rung, home_key, version, bundle)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (postcode, brain, rung, home_key)
           DO UPDATE SET version = EXCLUDED.version, bundle = EXCLUDED.bundle, computed_at = now()`,
          [postcode, brain, rung, homeKey, JSON.stringify(version), JSON.stringify(bundle)],
        );
      } catch {
        // Best-effort: a failed cache write must never fail
        // the check (migration 0006's rule for the run
        // record, applied to the cache).
      }
    },
  };
}

// ------------------------------------------------------------------
// Keys
// ------------------------------------------------------------------

type Rung12Resolution = Extract<AddressResolution, { rung: 1 | 2 }>;

// The brains' matching normal form (the lib/address.ts
// convention): upper case, punctuation becomes spaces, runs
// collapse. Used for key material only — the key needs to be
// stable for the same resolved home, nothing more.
function normKey(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// The home half of the key: at rung 1 the resolved home's
// own parts (PAON | SAON | street — two flats in one
// building never share an entry); at rung 2 the narrowing
// the list was cut by (street | building).
export function homeKeyOf(resolution: Rung12Resolution): string {
  if (resolution.rung === 1) {
    const a = resolution.address;
    return [a.paon ?? "", a.saon ?? "", a.street ?? ""].map(normKey).join("|");
  }
  return [resolution.street ?? "", resolution.building ?? ""].map(normKey).join("|");
}

// ------------------------------------------------------------------
// The serve path
// ------------------------------------------------------------------

// The stored bundle must agree with its own key before
// anything is served from it: a hand-corrupted or misplaced
// entry degrades to a recompute, never to a wrong answer.
function keyAgreement(bundle: unknown, kinds: readonly string[], postcode: string, rung: number) {
  if (typeof bundle !== "object" || bundle === null) return false;
  const b = bundle as { kind?: unknown; postcode?: unknown; rung?: unknown };
  return kinds.includes(b.kind as string) && b.postcode === postcode && b.rung === rung;
}

interface ServeOptions<TBundle> {
  brain: CacheBrain;
  resolution: Rung12Resolution;
  homeKey: string;
  kinds: readonly string[];
  compute: () => Promise<TBundle>;
  // False for bundles carrying a load-failure state — they
  // are never written (see the header).
  cacheable: (bundle: TBundle) => boolean;
  // The form stored in the entry, when it differs from the
  // served form (crime stores its stale line stripped).
  storable?: (bundle: TBundle) => unknown;
  // The served form of a stored bundle (crime recomputes
  // its stale line here, at serve, from the cached window;
  // flood re-composes its live-warnings block here, at
  // serve, from the live feed — M6.22 — so the hook may be
  // asynchronous; a synchronous hook is awaited unchanged).
  onServe?: (bundle: TBundle) => TBundle | Promise<TBundle>;
  // A further shape contract on the stored bundle, beyond
  // key agreement: a stored bundle that fails it degrades
  // to a recompute, never to a serve (the area bundle's
  // company-key presence rule, M6.13).
  shapeOk?: (bundle: unknown) => boolean;
  // Extra guard values that ride the version beside the
  // stamps and guards (the London planning kill switch,
  // D14): a flag the database cannot see, so the caller
  // supplies its current position and a flip busts the
  // entry on the version alone. An entry written before
  // the key existed degrades to a recompute, like every
  // other version change.
  versionExtra?: Record<string, number | string | null>;
  // BUG-442: share the miss-path compute between
  // concurrent callers for the same key and version (the
  // in-flight registry below). Opt-in per brain: the
  // short bundle's inputs differ per caller (report-depth
  // vs results-depth nearby) and only Results builds it,
  // so it carries nothing to share.
  shareFlight?: boolean;
}

// BUG-442: the in-flight registry for the miss-path
// compute — the district cache's pattern
// (lib/district-cache.ts), brought to the home bundles.
// The checking screen's part calls and the streamed
// results behind it arrive together, and on a cold
// postcode each would otherwise run the same build for
// the same bundle (two flood polygon builds contending
// on the small VPS while the visitor waits). The
// registry is anchored to globalThis (the sold-prices
// loads' pattern) because the serving runtime does not
// share one module instance between routes. A caller
// joins the in-flight compute and receives the very
// bundle the first caller computes. The entry evicts
// itself when the compute settles, success or failure
// alike: the next serve takes the ordinary cache path,
// and a failed compute is retried by the next serve
// exactly as before.
// One softening, stated plainly: two serves that join
// one build share the first caller's live-warnings
// composition (flood) and stale-line moment (crime) —
// the cache-hit path still refreshes both on every
// serve, and a shared build is by definition one
// serve moment.
const bundleBuildsGlobal = globalThis as typeof globalThis & {
  __cmnhBundleBuilds?: Map<string, Promise<unknown>>;
};
function bundleBuildsInFlight(): Map<string, Promise<unknown>> {
  bundleBuildsGlobal.__cmnhBundleBuilds ??= new Map();
  return bundleBuildsGlobal.__cmnhBundleBuilds;
}

async function serveCached<TBundle>(
  cache: BundleCache,
  opts: ServeOptions<TBundle>,
): Promise<TBundle> {
  const { resolution } = opts;
  const postcode = resolution.directory.postcode;
  const rung = resolution.rung;

  // The version is read BEFORE the compute: an entry written
  // from it can only ever vouch for data at most as new as
  // the bundle it sits beside, and any filing that lands
  // during the compute moves the next read's version and
  // busts the entry. The dangerous direction — new stamps
  // beside an older bundle — cannot occur. The caller's
  // versionExtra rides beside the guards, so a flag flip
  // busts the entry the same way a filing does.
  const baseVersion = await cache.versionFor(opts.brain, resolution);
  const version =
    baseVersion === null
      ? null
      : {
          stamps: baseVersion.stamps,
          guards: { ...baseVersion.guards, ...(opts.versionExtra ?? {}) },
        };
  if (version !== null) {
    const entry = await cache.readEntry(postcode, opts.brain, rung, opts.homeKey);
    if (
      entry &&
      versionsEqual(entry.version, version) &&
      keyAgreement(entry.bundle, opts.kinds, postcode, rung) &&
      (!opts.shapeOk || opts.shapeOk(entry.bundle))
    ) {
      const stored = entry.bundle as TBundle;
      return opts.onServe ? await opts.onServe(stored) : stored;
    }
  }

  // A miss computes, then writes when the bundle is
  // cacheable and the version resolved. BUG-442: with
  // shareFlight, concurrent serves for the same key and
  // version share one compute (see the registry above);
  // a serve whose version never resolved joins nothing,
  // and serves with different versions (a filing landed
  // between their version reads) never share.
  const flightKey =
    opts.shareFlight && version !== null
      ? canonical({ postcode, brain: opts.brain, rung, homeKey: opts.homeKey, version })
      : null;
  if (flightKey !== null) {
    const existing = bundleBuildsInFlight().get(flightKey);
    if (existing) return existing as Promise<TBundle>;
  }
  const run = (async (): Promise<TBundle> => {
    const bundle = await opts.compute();
    if (version !== null && opts.cacheable(bundle)) {
      await cache.writeEntry(
        postcode,
        opts.brain,
        rung,
        opts.homeKey,
        version,
        opts.storable ? opts.storable(bundle) : bundle,
      );
    }
    return bundle;
  })();
  if (flightKey !== null) {
    bundleBuildsInFlight().set(flightKey, run);
    const evict = () => {
      if (bundleBuildsInFlight().get(flightKey) === run) bundleBuildsInFlight().delete(flightKey);
    };
    void run.then(evict, evict);
  }
  return run;
}

// ------------------------------------------------------------------
// The cached builders — same shapes as the builders they wrap
// ------------------------------------------------------------------

export async function buildCrimeBundleCached(
  resolution: AddressResolution,
  source: CrimeDataSource,
  cache: BundleCache,
  options: CrimeBundleOptions = {},
): Promise<CrimeBundle> {
  if (resolution.rung === 3 || resolution.rung === 4)
    return buildCrimeBundle(resolution, source, options);
  const now = options.now ?? new Date();
  return serveCached(cache, {
    brain: "crime",
    resolution,
    homeKey: "",
    kinds: ["crime", "not-covered"],
    shareFlight: true,
    compute: () => buildCrimeBundle(resolution, source, options),
    // The not-filed state is a retry in disguise (M6.9's
    // handover): never written, so a later filing is always
    // seen by a fresh compute.
    cacheable: (bundle) => !(bundle.kind === "crime" && bundle.crime.state === "not-filed"),
    storable: (bundle) =>
      bundle.kind === "crime" && bundle.crime.state === "served"
        ? { ...bundle, crime: { ...bundle.crime, staleLine: null } }
        : bundle,
    onServe: (bundle) =>
      bundle.kind === "crime" && bundle.crime.state === "served"
        ? {
            ...bundle,
            crime: {
              ...bundle.crime,
              staleLine: crimeStaleLineForWindow(bundle.crime.windowTo, now),
            },
          }
        : bundle,
    // The M6.20 shape contract (D39, in the M6.18 pattern):
    // a served entry written before the step lacks the
    // calibration keys entirely, so it degrades to a
    // recompute rather than serving the calibration's
    // absence as current. (A recompute from a pre-step
    // artefact serves counts with calibration null —
    // correct, and the entry it writes is shape-valid:
    // the keys are present, their values null.) States
    // other than served carry no calibration and are
    // untouched by the contract.
    shapeOk: (bundle) => {
      if (typeof bundle !== "object" || bundle === null) return false;
      const b = bundle as { kind?: unknown; crime?: unknown };
      if (b.kind !== "crime") return true;
      const crime = b.crime as Record<string, unknown> | null | undefined;
      if (!crime || crime.state !== "served") return true;
      return "perHead" in crime && "englandFigure" in crime && "calibrationExplainer" in crime;
    },
  });
}

// ------------------------------------------------------------------
// The staged flood build behind the cache (the district
// screen's BUG-171 pattern, brought to the flood bundle):
// the registry holds the build itself, not just its
// bundle promise, so the checking screen's per-layer
// parts join the same single flight as the streamed
// results and settle layer by layer. One build, one
// filing, per postcode — the per-layer endpoints never
// start a second build. The registry is anchored to
// globalThis (the sold-prices loads' pattern) because
// the serving runtime does not share one module instance
// between routes. A caller joins the in-flight build and
// receives the very build the first caller started. The
// entry evicts itself when the bundle settles, success or
// failure alike: the next serve takes the ordinary cache
// path, and a failed build is retried by the next serve
// exactly as before.
// One softening, stated plainly: two serves that join
// one build share the first caller's live-warnings
// composition — the cache-hit path still refreshes the
// warnings on every serve, and a shared build is by
// definition one serve moment. A second softening, also
// stated: the registry key carries no version (the
// district registry's shape, not serveCached's
// version-keyed flight) — a filing that lands while a
// build runs moves the next read's version and busts the
// entry the build writes, exactly as a filing landing
// during serveCached's compute does.
// ------------------------------------------------------------------
const floodBuildsGlobal = globalThis as typeof globalThis & {
  __cmnhFloodBuilds?: Map<string, FloodBuild>;
};

function floodBuildsInFlight(): Map<string, FloodBuild> {
  floodBuildsGlobal.__cmnhFloodBuilds ??= new Map();
  return floodBuildsGlobal.__cmnhFloodBuilds;
}

export function floodBuildFor(
  resolution: AddressResolution,
  source: FloodDataSource,
  cache: BundleCache,
  options: FloodBundleOptions = {},
): FloodBuild {
  // Rung 3/4 never touch the cache (buildFloodBundleCached's
  // bypass, kept): the staged build answers the named state
  // directly, with no registry entry to evict.
  if (resolution.rung === 3 || resolution.rung === 4)
    return startFloodBuild(resolution, source, options);
  const key = `flood:${resolution.directory.postcode}:${resolution.rung}`;
  const inFlight = floodBuildsInFlight();
  const existing = inFlight.get(key);
  if (existing) return existing;
  const build = startFloodBuildCached(resolution, source, cache, options);
  inFlight.set(key, build);
  const evict = () => {
    if (inFlight.get(key) === build) inFlight.delete(key);
  };
  void build.bundle.then(evict, evict);
  return build;
}

// A build whose every promise derives from one filed bundle
// (the cache-hit path): the layers were computed when the
// entry was filed, so each layer answers done at once, and
// the bundle is the stored answer (its live warnings
// composed fresh by the caller, as ever).
function floodBuildFromBundle(bundle: FloodBundle): FloodBuild {
  const done = Promise.resolve({ state: "done" }) as Promise<FloodLayerProgress>;
  return {
    layers: {
      flood_zone: done,
      rofrs: done,
      rofsw: done,
      defences: done,
      rofrs_cc: done,
      rofsw_cc: done,
    },
    bundle: Promise.resolve(bundle),
  };
}

// The M6.22 shape contract, in the established pattern:
// a stored served entry written before the step lacks the
// liveWarnings key entirely, so it degrades to a recompute
// rather than serving the block's absence as current. (The
// stored value is null by design — the key's presence is
// the contract.) The defences key (M6.27) extends the same
// contract: a pre-M6.27 entry carries no defences block and
// degrades to a recompute; the stored form KEEPS the block
// (it is filed data, unlike the live warnings), so presence
// is again the whole test. The climate key (M6.28) extends
// it once more, identically: a pre-M6.28 entry carries no
// climate block and recomputes; the stored form keeps the
// block whole (filed data, serve-time-stable). The maps key
// (M8.3) extends it a third time, identically: a pre-M8.3
// entry carries no map geometry and recomputes; the stored
// form keeps the geometry whole. The maps.streetRead marker
// (BUG-116) extends it a fourth time: a bundle stored before
// the banded wide street read carries maps without the
// marker, so it recomputes rather than serving its starved
// outer streets — the cache-version move the fix requires.
function floodShapeOk(bundle: unknown): boolean {
  if (typeof bundle !== "object" || bundle === null) return false;
  const b = bundle as { kind?: unknown; flood?: unknown };
  if (b.kind !== "flood") return true;
  const flood = b.flood as Record<string, unknown> | null | undefined;
  if (!flood || flood.state !== "served") return true;
  const maps = flood.maps as Record<string, unknown> | null | undefined;
  return (
    "liveWarnings" in flood &&
    "defences" in flood &&
    "climate" in flood &&
    "maps" in flood &&
    !!maps &&
    typeof maps === "object" &&
    "streetRead" in maps
  );
}

// The live-warnings block (M6.22, decision D42) is never
// stored: the entry holds the filed answer with the block
// stripped to null, and the block is composed fresh on
// every serve — the crime stale-line pattern, one step
// further (crime's line is recomputed from stored fields;
// flood's block is re-fetched from the live feed). A bundle
// cached before a warning is raised serves the warning on
// its next read; a lapsed warning disappears with no cache
// write in between.
function floodStorable(bundle: FloodBundle): unknown {
  return bundle.kind === "flood" && bundle.flood.state === "served"
    ? { ...bundle, flood: { ...bundle.flood, liveWarnings: null } }
    : bundle;
}

// The cache probe stands in front of the build (the version
// is read BEFORE the compute, the D29 discipline: a filing
// that lands during the compute moves the next read's
// version and busts the entry), so the returned build's
// promises derive from an inner build that resolves once
// the probe answers: a hit serves the stored bundle's
// layers as done at once (its warnings composed fresh, as
// ever); a miss starts the staged build and chains the
// cache write onto its bundle exactly as the once-path
// wrote it.
function startFloodBuildCached(
  resolution: Extract<AddressResolution, { rung: 1 | 2 }>,
  source: FloodDataSource,
  cache: BundleCache,
  options: FloodBundleOptions = {},
): FloodBuild {
  const now = options.now ?? new Date();
  // BUG-179: the live-warnings fetch starts here, at
  // request start, alongside the cache reads — the
  // version read, the entry read and (on a miss) the
  // filed composition all run under it, and it is
  // joined exactly once: at composition on a miss, in
  // the serve hook on a hit. The fetch starts only
  // where a served England answer will use it (rungs
  // 1–2, England); anywhere else no request is made.
  // composeFloodLiveWarnings never throws — a failed
  // feed is the unavailable state — so the in-flight
  // promise is safe to hold across the cache reads.
  // The warnings remain live-fetched on every serve
  // (decision D42 untouched) — only the waiting
  // overlaps.
  const liveWarningsPromise =
    nationOf(resolution.directory.lsoaCode) === "england" && options.warningSource
      ? composeFloodLiveWarnings(
          options.warningSource,
          resolution.directory.latitude,
          resolution.directory.longitude,
          now,
        )
      : null;
  const inner: Promise<FloodBuild> = (async () => {
    const version = await cache.versionFor("flood", resolution);
    if (version !== null) {
      const entry = await cache.readEntry(
        resolution.directory.postcode,
        "flood",
        resolution.rung,
        "",
      );
      if (
        entry &&
        versionsEqual(entry.version, version) &&
        keyAgreement(
          entry.bundle,
          ["flood", "not-covered"],
          resolution.directory.postcode,
          resolution.rung,
        ) &&
        floodShapeOk(entry.bundle)
      ) {
        const stored = entry.bundle as FloodBundle;
        if (stored.kind === "flood" && stored.flood.state === "served" && liveWarningsPromise) {
          return floodBuildFromBundle({
            ...stored,
            flood: { ...stored.flood, liveWarnings: await liveWarningsPromise },
          });
        }
        return floodBuildFromBundle(stored);
      }
    }

    const fresh = startFloodBuild(resolution, source, {
      ...options,
      liveWarningsPromise: liveWarningsPromise ?? undefined,
    });
    const bundle = fresh.bundle.then(async (built) => {
      if (version !== null) {
        await cache.writeEntry(
          resolution.directory.postcode,
          "flood",
          resolution.rung,
          "",
          version,
          floodStorable(built),
        );
      }
      return built;
    });
    return { layers: fresh.layers, bundle };
  })();
  const derive = <T>(pick: (build: FloodBuild) => Promise<T>): Promise<T> => {
    const promise = inner.then(pick);
    void promise.catch(() => {});
    return promise;
  };
  return {
    layers: {
      flood_zone: derive((build) => build.layers.flood_zone),
      rofrs: derive((build) => build.layers.rofrs),
      rofsw: derive((build) => build.layers.rofsw),
      defences: derive((build) => build.layers.defences),
      rofrs_cc: derive((build) => build.layers.rofrs_cc),
      rofsw_cc: derive((build) => build.layers.rofsw_cc),
    },
    bundle: derive((build) => build.bundle),
  };
}

export async function buildFloodBundleCached(
  resolution: AddressResolution,
  source: FloodDataSource,
  cache: BundleCache,
  options: FloodBundleOptions = {},
): Promise<FloodBundle> {
  // The cached builder is the staged build's bundle
  // promise — every flood caller, the checking screen's
  // parts and the streamed results alike, joins one
  // build per postcode.
  return floodBuildFor(resolution, source, cache, options).bundle;
}

export async function buildNearbyBundleCached(
  resolution: AddressResolution,
  source: NearbyDataSource,
  cache: BundleCache,
  options: NearbyBundleOptions = {},
): Promise<NearbyBundle> {
  if (resolution.rung === 3 || resolution.rung === 4)
    return buildNearbyBundle(resolution, source, options);
  // The flag position the caller is building for — the
  // shipped constant unless a test passes the seam value —
  // is part of the stored shape's contract (see shapeOk):
  // flipping INDUSTRIAL_SITES_ENABLED needs NO cache purge
  // (decision D60) because an entry written under the other
  // position fails the presence agreement and recomputes.
  const industrialEnabled = options.industrialSitesEnabled ?? INDUSTRIAL_SITES_ENABLED;
  // BUG-181: the school-list depth is part of the cache
  // identity — the report serves five schools where the
  // results page serves three, and a shape check alone
  // cannot tell a ≤3-place report-depth entry from a
  // results-depth one. The depth rides the existing
  // home_key column ("" for the results depth, the depth
  // itself for any other): no migration, no SQL change,
  // the key stays (postcode, brain, rung, home_key).
  // Pre-BUG-181 entries are all results depth (the
  // report never wrote entries), so their "" key stays
  // correct — nothing already stored needs moving.
  const schoolListSize = options.schoolListSize ?? LIST_SIZE;
  const homeKey = schoolListSize === LIST_SIZE ? "" : `schools-${schoolListSize}`;
  return serveCached(cache, {
    brain: "nearby",
    resolution,
    homeKey,
    kinds: ["distances"],
    shareFlight: true,
    compute: () => buildNearbyBundle(resolution, source, options),
    cacheable: () => true,
    // The M6.18 shape contract: the secondary category's
    // answer carries the selective gloss's field
    // (nearestSelectiveLine, key present, value possibly
    // null). An entry written before M6.18 lacks the key,
    // so it degrades to a recompute rather than serving
    // the gloss's absence as current. The M6.22 contract
    // extends it in the same pattern: the bundle carries
    // the schoolDeadlines key (present, value null outside
    // England and Wales) — an entry written before the
    // step lacks it and degrades to a recompute. The
    // M6.24 contract extends it again: the categories must
    // include the maternity answer — an entry written
    // before the step holds twenty categories and degrades
    // to a recompute rather than serving a bundle with no
    // maternity answer as current. The M6.25 contract
    // extends it once more: every place the GP, A&E and
    // maternity answers serve must carry the cqcRating key
    // (the filed rating, or null where none files) — an
    // entry written before the step serves those places
    // without the key and degrades to a recompute rather
    // than serving ratingless health rows as current. The
    // M6.32 contract extends it in the flag pattern (the
    // area bundle's company-ownership clause): the bundle's
    // industrialSites key must be present exactly when the
    // flag position being built for is on — an entry
    // written before the step, or under the other flag
    // position, degrades to a recompute, which is what
    // makes the D60 flip purge-free. The M6.33 contract
    // extends it in the M6.24/M6.25 pattern: the categories
    // must include the sixth-forms answer, and every place
    // the secondary answer serves must carry the sixthForm
    // key (the filed flag, or null where none files) — an
    // entry written before the step degrades to a
    // recompute rather than serving markerless secondary
    // rows, or a bundle with no sixth-forms answer, as
    // current. No loader stamp in the version vector moves
    // when the step deploys (the schools filing is
    // unchanged), so only this presence rule catches it.
    // The M6.34 contract extends it in the same pattern:
    // every place the secondary answer serves must carry
    // the destinations key (the composed block, present in
    // every state including not-filed) — an entry written
    // before the step degrades to a recompute rather than
    // serving destinationless secondary rows as current.
    // The M8.1 contract extends it once more: every place
    // every category serves must carry its filed
    // coordinates (latitude and longitude, both numbers),
    // and a non-null beyondNearest must carry them too —
    // the report's Section 5 map pins from the bundle, so
    // an entry written before the step degrades to a
    // recompute rather than serving coordinateless places
    // as current. No loader stamp moves when the step
    // deploys (the filings are unchanged), so only this
    // presence rule catches it.
    shapeOk: (bundle) => {
      if (typeof bundle !== "object" || bundle === null) return false;
      if ("industrialSites" in bundle !== industrialEnabled) return false;
      if (!("schoolDeadlines" in bundle)) return false;
      const categories = (bundle as { categories?: unknown }).categories;
      if (!Array.isArray(categories)) return false;
      const byCategory = (key: string) =>
        categories.find(
          (c) =>
            typeof c === "object" && c !== null && (c as { category?: unknown }).category === key,
        );
      const secondary = byCategory("schools-secondary");
      const maternity = byCategory("maternity");
      const sixthForms = byCategory("sixth-forms");
      if (!(
        typeof secondary === "object" &&
        secondary !== null &&
        "nearestSelectiveLine" in secondary &&
        // The BUG-108 contract: the secondary answer
        // carries selectiveSchools (the list form of
        // the selective fact) — an entry written before
        // the stack serves the single-nearest shape and
        // degrades to a recompute (the BUG-096 rule).
        Array.isArray((secondary as { selectiveSchools?: unknown }).selectiveSchools) &&
        typeof maternity === "object" &&
        maternity !== null &&
        typeof sixthForms === "object" &&
        sixthForms !== null
      ))
        return false;
      for (const key of ["gp", "ae", "maternity"]) {
        const answer = byCategory(key) as { places?: unknown } | undefined;
        if (!answer || !Array.isArray(answer.places)) return false;
        for (const place of answer.places) {
          if (typeof place !== "object" || place === null || !("cqcRating" in place)) return false;
        }
      }
      const secondaryAnswer = secondary as { places?: unknown };
      if (!Array.isArray(secondaryAnswer.places)) return false;
      for (const place of secondaryAnswer.places) {
        if (typeof place !== "object" || place === null || !("sixthForm" in place)) return false;
        if (!("destinations" in place)) return false;
      }
      // The M8.1 coordinates clause: every category's
      // places, and every non-null beyondNearest.
      for (const entry of categories) {
        if (typeof entry !== "object" || entry === null) return false;
        const answer = entry as { places?: unknown; beyondNearest?: unknown };
        if (!Array.isArray(answer.places)) return false;
        for (const place of answer.places) {
          if (typeof place !== "object" || place === null) return false;
          const coords = place as { latitude?: unknown; longitude?: unknown };
          if (typeof coords.latitude !== "number" || typeof coords.longitude !== "number")
            return false;
        }
        if (answer.beyondNearest !== null && answer.beyondNearest !== undefined) {
          if (typeof answer.beyondNearest !== "object") return false;
          const coords = answer.beyondNearest as { latitude?: unknown; longitude?: unknown };
          if (typeof coords.latitude !== "number" || typeof coords.longitude !== "number")
            return false;
        }
      }
      return true;
    },
  });
}

export async function buildAreaBundleCached(
  resolution: AddressResolution,
  source: AreaDataSource,
  cache: BundleCache,
  options: AreaBundleOptions = {},
): Promise<AreaBundle> {
  if (resolution.rung === 3 || resolution.rung === 4)
    return buildAreaBundle(resolution, source, options);
  // The flag position the caller is building for — the
  // shipped constant unless a test passes the seam value —
  // is part of the stored shape's contract (see shapeOk).
  const companyEnabled = options.companyOwnershipEnabled ?? COMPANY_OWNERSHIP_ENABLED;
  const londonEnabled = options.londonPlanningEnabled ?? londonPlanningEnabledDefault();
  return serveCached(cache, {
    brain: "area",
    resolution,
    homeKey: homeKeyOf(resolution),
    kinds: ["area-bundle"],
    shareFlight: true,
    // The kill switch's position rides the version (see
    // versionExtra): a flip busts the entry in either
    // direction, so a London home never keeps a handed-off
    // bundle after the flag flips on, and a filed bundle
    // never survives the flag flipping off.
    versionExtra: { londonPlanningEnabled: londonEnabled ? 1 : 0 },
    compute: () => buildAreaBundle(resolution, source, options),
    // An EPC section in its not-filed state means the cold
    // load was attempted and failed (or is not possible):
    // the retry lives inside buildEpc, which a cache hit
    // never calls, so the bundle is never written. (The
    // company section's own not-filed state is NOT a
    // write-skip: its guard counts sit in the version
    // vector, so the first filing busts the entry — the
    // stable not-filed reasoning in the header.)
    cacheable: (bundle) =>
      !(bundle.kind === "area-bundle" && bundle.sections.epc.state === "not-filed"),
    // The company key's presence must agree with the
    // current flag position: flag on + key absent, or flag
    // off + key present, degrades to a recompute — absence
    // by staleness would be indistinguishable from the flag
    // itself, and a flipped-off entry must never surface
    // the section it was written with. The building-safety
    // key (M6.16) is unconditional: it must be present, so
    // an entry written before the step degrades to a
    // recompute rather than serving sectionless. The
    // broadband and mobile keys (M6.17) are unconditional
    // in the same way. The M6.18 explainer fields extend
    // the contract in step (D37): the nature section's
    // ancient-woodland inventory line must be a string,
    // the council-tax and benefits sections must carry
    // their new line fields (keys present, values possibly
    // null), and every served EPC certificate must carry
    // its ratingLine key — an entry written before M6.18
    // degrades to a recompute rather than serving the new
    // lines' absence as current. Where the company section
    // is present (flag on), its snapshots must carry the
    // SIC line's key in the same way. The air section's
    // yardsticks key (M6.29) is unconditional in the same
    // way: the yardsticks derive from code constants and
    // the already-filed figures, no loader stamp in the
    // version vector moves when the step deploys, so only
    // this presence rule stops a pre-step entry serving
    // the block's absence as current (the M6.25 pattern).
    shapeOk: (bundle) => {
      if (typeof bundle !== "object" || bundle === null) return false;
      const sections = (bundle as { sections?: unknown }).sections;
      if (typeof sections !== "object" || sections === null) return false;
      if (!(
        "companyOwnership" in sections === companyEnabled &&
        "buildingSafety" in sections &&
        "broadband" in sections &&
        "mobile" in sections
      ))
        return false;
      const s = sections as Record<string, Record<string, unknown> | undefined>;
      const nature = s.nature;
      if (!nature || typeof nature.ancientWoodlandInventoryLine !== "string") return false;
      const councilTax = s.councilTax;
      if (!councilTax || !("bandsLine" in councilTax)) return false;
      const benefits = s.benefits;
      if (!benefits || !("basesLine" in benefits)) return false;
      const epc = s.epc;
      if (!epc || !Array.isArray(epc.certificates)) return false;
      if (
        !epc.certificates.every(
          (cert) => typeof cert === "object" && cert !== null && "ratingLine" in cert,
        )
      )
        return false;
      // The M6.21 presence rules, in the same pattern: the
      // constraints section must carry its brownfield and
      // built-up-area sub-blocks, the heritage section its
      // four new layers, and every served EPC certificate
      // its improvements key (present, value null for a
      // pre-widening artefact) — an entry written before
      // the step lacks all of them and degrades to a
      // recompute rather than serving their absence as
      // current.
      const constraints = s.constraints;
      if (!constraints || !("brownfield" in constraints) || !("builtUpArea" in constraints))
        return false;
      const heritage = s.heritage;
      if (
        !heritage ||
        !("worldHeritageSites" in heritage) ||
        !("battlefields" in heritage) ||
        !("protectedWrecks" in heritage) ||
        !("worldHeritageBufferZones" in heritage)
      )
        return false;
      // The M8.10 presence rule, in the same pattern: the
      // heritage section must carry its parksAndGardens
      // layer (present on every fresh bundle, in every
      // state — the layer composes through the same
      // heritage loaders already in the version vector, so
      // no stamp moves when the step deploys) — an entry
      // written before the step lacks the key entirely and
      // degrades to a recompute rather than the report
      // reading the layer's absence as current.
      if (!("parksAndGardens" in heritage)) return false;
      if (
        !epc.certificates.every(
          (cert) => typeof cert === "object" && cert !== null && "improvements" in cert,
        )
      )
        return false;
      // The M6.29 presence rule, in the same pattern: the
      // air section must carry its yardsticks key (present
      // on every served bundle; the value is null in the
      // not-filed state) — an entry written before the
      // step lacks it and degrades to a recompute.
      const air = s.air;
      if (!air || !("yardsticks" in air)) return false;
      // The M6.30 presence rule, in the same pattern and
      // the same section: the air section must carry its
      // aqma key (present on every served bundle, in both
      // arms — the block's state carries not-filed). The
      // area version vector has no planning-layers
      // component that moves when the step deploys, so
      // only this rule stops a pre-step entry serving the
      // block's absence as current (the M6.25 pattern).
      if (!("aqma" in air)) return false;
      // The M6.31 presence rule, in the same pattern:
      // the chargingZones section is unconditional (the
      // seventeenth section, present in every bundle) —
      // an entry written before the step lacks it and
      // degrades to a recompute rather than serving its
      // absence as current.
      if (!("chargingZones" in sections)) return false;
      const company = s.companyOwnership;
      if (company) {
        const titles = [
          ...((company.ownTitles as unknown[]) ?? []),
          ...((company.buildingTitles as unknown[]) ?? []),
        ];
        const snapshotsOk = titles.every((title) => {
          const snapshot = (title as { snapshot?: unknown }).snapshot;
          return (
            snapshot === null ||
            (typeof snapshot === "object" && snapshot !== null && "sicCodesLine" in snapshot)
          );
        });
        if (!snapshotsOk) return false;
      }
      return true;
    },
  });
}

// BUG-180: the derived short bundle, cached beside the
// brains it derives from. The derivation is pure, so a
// stored entry serves byte-identical until a filing moves
// any input's stamp (the version is the union of the four
// brains' items plus load-sold-prices — the sold bundle
// is a short input with no cache of its own). Two inputs
// are serve-time, never frozen: the flood live-warnings
// block (D42 — stored stripped to null, re-projected
// from the freshly served flood bundle) and crime's
// stale line (stored stripped to null, re-projected
// from the freshly served crime bundle). Rungs 3–4 are
// never cached (same rule).
export async function buildShortBundleCached(
  resolution: AddressResolution,
  input: ShortBundleInput,
  cache: BundleCache,
  options: AreaBundleOptions = {},
): Promise<ShortBundle> {
  if (resolution.rung === 3 || resolution.rung === 4) return buildShortBundle(input);
  // The kill switch's position rides the version, as on
  // the area builder: the short derives from the area
  // bundle, so a flip must bust the short entry too, not
  // just the area entry it derives from.
  const londonEnabled = options.londonPlanningEnabled ?? londonPlanningEnabledDefault();
  return serveCached(cache, {
    brain: "short",
    resolution,
    homeKey: homeKeyOf(resolution),
    kinds: ["short-bundle"],
    versionExtra: { londonPlanningEnabled: londonEnabled ? 1 : 0 },
    compute: async () => buildShortBundle(input),
    // BUG-173 (run #36): a short whose sold section is the
    // cold-load degrade state is NEVER written. The sold
    // bundle has no cache of its own, and a brain-invoked
    // per-postcode cold load moves nothing in this version
    // — no loader_run_items stamp (the cold load is not a
    // runner run) and no guard (no price_paid-count guard
    // rides it) — so a written gathering short would serve
    // "still being gathered" on every later visit even
    // after the load lands and every fresh sold read says
    // loaded-none. The earlier comment claimed the inputs'
    // cacheability guarded the retry; for sold it does not
    // — sold's retry lives in buildSoldPricesBundle, which
    // a cache hit never calls. The not-covered sold state
    // (Scotland / Northern Ireland) stays cacheable: it is
    // nation-keyed and never moves on a filing. The same
    // write-skip rule the area bundle applies to a
    // not-filed EPC section, applied here to sold.
    cacheable: (bundle) =>
      !(
        bundle.kind === "short-bundle" &&
        (bundle.sections as { soldPrices?: { state?: unknown } }).soldPrices?.state ===
          "unavailable"
      ),
    storable: (bundle) => {
      if (bundle.kind !== "short-bundle") return bundle;
      const sections = { ...bundle.sections };
      if (sections.flood.state === "served")
        sections.flood = { ...sections.flood, liveWarnings: null };
      if (sections.crime.state === "served")
        sections.crime = { ...sections.crime, staleLine: null };
      return { ...bundle, sections };
    },
    onServe: async (bundle) => {
      if (bundle.kind !== "short-bundle") return bundle;
      const sections = { ...bundle.sections };
      if (
        sections.flood.state === "served" &&
        input.flood.kind === "flood" &&
        input.flood.flood.state === "served"
      )
        sections.flood = {
          ...sections.flood,
          liveWarnings: projectShortFloodLiveWarnings(input.flood.flood.liveWarnings),
        };
      if (
        sections.crime.state === "served" &&
        input.crime.kind === "crime" &&
        input.crime.crime.state === "served"
      )
        sections.crime = { ...sections.crime, staleLine: input.crime.crime.staleLine };
      return { ...bundle, sections };
    },
    shapeOk: (bundle) => {
      if (typeof bundle !== "object" || bundle === null) return false;
      const b = bundle as { kind?: unknown; sections?: Record<string, unknown> };
      if (b.kind !== "short-bundle") return true;
      const sections = b.sections;
      if (typeof sections !== "object" || sections === null) return false;
      const keys = [
        "soldPrices",
        "flood",
        "crime",
        "epc",
        "councilTax",
        "constraints",
        "heritage",
        "nature",
        "air",
        "noise",
        "broadband",
        "nearby",
      ];
      if (!keys.every((key) => key in sections)) return false;
      // The planning hand-off is present in every rung
      // 1–2 bundle (M7.9); a stored entry without it
      // predates the hand-off and degrades to a
      // recompute.
      if (!("planningApplications" in sections)) return false;
      // The company pick is present exactly while the
      // flag is on — the M6.13 flag pattern, applied to
      // the derivation: a flip busts the entry rather
      // than serving a stale pick.
      if ("companyOwnership" in sections !== COMPANY_OWNERSHIP_ENABLED) return false;
      const flood = sections.flood as { state?: unknown } | null;
      if (
        flood &&
        typeof flood === "object" &&
        flood.state === "served" &&
        !("liveWarnings" in flood)
      )
        return false;
      const crime = sections.crime as { state?: unknown } | null;
      if (crime && typeof crime === "object" && crime.state === "served" && !("staleLine" in crime))
        return false;
      return true;
    },
  });
}

// ------------------------------------------------------------------
// The wired set — one database handle, the real sources, the
// cache. The shape a future check orchestrator calls.
// ------------------------------------------------------------------

export interface CachedBrains {
  buildCrimeBundle(
    resolution: AddressResolution,
    options?: CrimeBundleOptions,
  ): Promise<CrimeBundle>;
  buildFloodBundle(resolution: AddressResolution): Promise<FloodBundle>;
  // One layer's progress from the same staged build the
  // bundle comes from — the checking screen's per-layer
  // parts join the build the flood part and the streamed
  // results share, never a second build.
  floodLayerProgress(
    resolution: AddressResolution,
    layer: FloodProgressLayer,
  ): Promise<FloodLayerProgress>;
  buildNearbyBundle(
    resolution: AddressResolution,
    options?: NearbyBundleOptions,
  ): Promise<NearbyBundle>;
  buildAreaBundle(resolution: AddressResolution): Promise<AreaBundle>;
  // BUG-180: the derived short bundle, cached beside the
  // brains it derives from — same cache, same version
  // discipline, the five bundles as input.
  buildShortBundle(
    resolution: AddressResolution,
    input: ShortBundleInput,
    options?: AreaBundleOptions,
  ): Promise<ShortBundle>;
}

export function createCachedBrains(db: AddressQueryable): CachedBrains {
  const cache = createBundleCache(db);
  const crimeSource = createCrimeSource(db);
  const floodSource = createFloodSource(db);
  // The live flood-warnings feed (M6.22): composed at serve
  // time through the cached flood builder, never stored.
  const floodWarningSource = createFloodWarningSource();
  const nearbySource = createNearbySource(db);
  const areaSource = createAreaSource(db);
  return {
    buildCrimeBundle: (resolution, options) =>
      buildCrimeBundleCached(resolution, crimeSource, cache, options),
    buildFloodBundle: (resolution) =>
      buildFloodBundleCached(resolution, floodSource, cache, {
        warningSource: floodWarningSource,
      }),
    floodLayerProgress: (resolution, layer) =>
      floodBuildFor(resolution, floodSource, cache, {
        warningSource: floodWarningSource,
      }).layers[layer],
    buildNearbyBundle: (resolution, options) =>
      buildNearbyBundleCached(resolution, nearbySource, cache, options),
    buildAreaBundle: (resolution) => buildAreaBundleCached(resolution, areaSource, cache),
    buildShortBundle: (resolution, input, options) =>
      buildShortBundleCached(resolution, input, cache, options ?? {}),
  };
}
