// Nature designations loader (plan step M5.3). Files SSSI,
// SAC, SPA and Ramsar designations and the merged ancient
// woodland layer from Natural England's ArcGIS services,
// following the user-seat gap check of 12 Nov 2026:
//
//   npm run load:nature-designations
//   npm run load:nature-designations -- --verify-only
//   npm run load:nature-designations -- --file tests/fixtures/nature-designations
//
// What the gap check changed, and where it lives in this file:
//   - L1, ancient woodland is TWO inventories. The original
//     (compiled to a 2-hectare minimum) is explicitly "not
//     definitive"; the revised inventory republishes county by
//     county under Natural England's own precedence rule —
//     "where available this dataset takes precedence" — with
//     the rollout mid-flight (Surrey is not a completed county).
//     Reading either alone is wrong at the golden homes:
//     original-only puts Birkdale's nearest wood at 0.85 miles
//     (merged: 0.39) and revised-only finds 12 polygons within
//     5 miles of the Epsom flat where the original has 145.
//     This loader files ONE ancient_woodland layer per run —
//     revised polygons win where they intersect originals,
//     originals stand elsewhere — with `detail` recording which
//     inventory each polygon came from, and the log line
//     carrying both read counts plus the replaced count, so the
//     run record proves both services were read. The serving
//     rule that follows: the ancient-woodland absence answer is
//     "no ancient woodland recorded in the inventory", never
//     "there is no ancient woodland".
//   - L2, features are not sites. SAC files ~7 rows per site;
//     every log line here carries BOTH the feature count and
//     the distinct site count (by site code), asserted
//     separately — a rows-only count would inflate the European
//     layers several-fold and make the empty-result proof
//     meaningless.
//   - L3, "current" needs a status filter. 36 SAC features are
//     STATUS "Candidate" (6 sites) — not designations in law.
//     SAC files Designated only, SPA Classified, Ramsar Listed;
//     the rest are counted in the log line, never filed.
//   - L4, SSSI Units (28,305 condition-assessment polygons) are
//     never read, let alone filed: they would multiply every
//     SSSI ~7x and smuggle condition verdicts into a product
//     that prints no verdicts.
//   - L6, blank woodland names are normal data (the nearest
//     revised polygon to Birkdale is unnamed; all four nearest
//     originals to Epsom are). Names file exactly as published,
//     blank included — dropping them moves Birkdale's headline
//     from 0.39 to 0.84 miles.
//
// The four statutory layers are complete registers, so their
// "none found" answers hold at full strength; the empty-result
// proof is the same as M5.2's — per layer, features read ==
// features filed against the service's own count, recomputed in
// the same run, with the golden homes' answers asserted against
// the filed set.
//
// Ancient woodland has no site code — its polygons are the
// unit — so source_reference files the service's OBJECTID with
// an inventory prefix (AWI- / AWI-R-). Natural England publishes
// no per-row quality flag, so `quality` files NULL for every
// nature row rather than inventing one.
//
// Sources: Natural England ArcGIS feature services, Open
// Government Licence v3.0. Source dates are each service's own
// data-edit date from its layer metadata. Distances are to the
// nearest polygon edge on the longitude-scaled plane (miles =
// degrees of latitude x 69.05), the prep's basis.
//
// Transport, measured live on 12 Nov 2026: these services
// intermittently close connections mid-transfer ("other side
// closed"), and the odds rise with page size and transfer
// time — a 1,000-feature SSSI page is 56 MB and takes ~27
// seconds, the woodland services slow to 60–70 seconds per
// 2,000-polygon page at deep offsets, and one full read died
// three times before this design settled. So pages stay
// small (250–1,000 features, roughly 5–15 MB a page) and
// fetch with patient retries. Retries and page sizes change
// nothing about the data — the count oracle still has to
// reconcile exactly.
//
// BUG-195 (23 Nov 2026): the reads used to accumulate every
// service's features into one array, process them into a
// whole-layer item set, and then map the filed set into a
// second whole-dataset array of WKT rows before inserting
// anything — both woodland inventories' flat geometry
// (~30M vertices across the pair) held at once, plus the
// raw GeoJSON behind it. The reads now stream in the
// BUG-187 flood shape: each validated page is processed as
// it lands and handed to the staging inserter inside the
// one swap transaction, the golden checks run over the
// flood sift, and the counts are scalars. Two retentions
// are properties of the contracts, not of the read: the
// REVISED woodland inventory's items are the merge
// substrate (an original files only where no revised
// polygon intersects it — the L1 rule is judged in JS, so
// the revised set is held, in the flat storage this file
// already uses, while the originals stream past it), and
// the statutory layers' site-code sets (L2 counts sites,
// not rows — keys only, never rows). The sift window for
// this loader is 8 miles: its pinned golden distances run
// to 7.05 miles (the SPA / Ramsar nearests), beyond the
// flood loaders' 2-mile pins.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createLoaderResume } from "./loader-resume.mjs";
import { checkDiskGate, DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import { isTransientFetchError, TRANSIENT_RETRY_BUDGET_MS } from "./flood-resume.mjs";
import { createGoldenSift } from "./flood-stream.mjs";
import {
  createBatchWatch,
  createProgressLogger,
  formatCount,
  formatDuration,
  withFilingPulse,
} from "./progress.mjs";
import { createShortPageTracker, isShortPage, verifyReadCounts } from "./read-tolerance.mjs";

const NE_BASE = "https://services.arcgis.com/JJzESW51TqeY9uat/arcgis/rest/services";
const ORGANISATION = "Natural England";

export const HOMES = {
  "CM3 2JT": { lat: 51.776176, lng: 0.60387 },
  "E16 1GN": { lat: 51.515224, lng: 0.021177 },
  "KT17 1FH": { lat: 51.344571, lng: -0.247104 },
};

export const SERVICES = {
  sssi: {
    service: "SSSI_England",
    file: "sssi.geojson",
    constraintType: "sssi",
    label: "SSSI",
    sourceName: "Natural England — Sites of Special Scientific Interest (England)",
    fields: ["OBJECTID", "REF_CODE", "NAME", "MEASURE", "HYPERLINK"],
    nameField: "NAME",
    codeField: "REF_CODE",
    detailField: "HYPERLINK",
    keepStatus: null,
    pageCap: 250,
  },
  sac: {
    service: "Special_Areas_of_Conservation_England",
    // BUG-418: Natural England renumbered the SAC layer — the
    // service now serves its layer as 1, not 0 (layer 0 returns
    // HTTP 400 "layer not found", verified live 6 Dec 2026).
    // Every other service here still serves layer 0.
    layerId: 1,
    file: "sac.geojson",
    constraintType: "sac",
    label: "SAC",
    sourceName: "Natural England — Special Areas of Conservation (England)",
    fields: ["OBJECTID", "SAC_NAME", "SAC_CODE", "SAC_AREA", "STATUS", "GIS_DATE", "VERSION"],
    nameField: "SAC_NAME",
    codeField: "SAC_CODE",
    statusField: "STATUS",
    keepStatus: "Designated",
    detailField: "STATUS",
  },
  spa: {
    service: "Special_Protection_Areas_England",
    file: "spa.geojson",
    constraintType: "spa",
    label: "SPA",
    sourceName: "Natural England — Special Protection Areas (England)",
    fields: ["OBJECTID", "SPA_NAME", "SPA_CODE", "SPA_AREA", "STATUS", "GIS_DATE", "VERSION"],
    nameField: "SPA_NAME",
    codeField: "SPA_CODE",
    statusField: "STATUS",
    keepStatus: "Classified",
    detailField: "STATUS",
  },
  ramsar: {
    service: "Ramsar_England",
    file: "ramsar.geojson",
    constraintType: "ramsar",
    label: "Ramsar",
    sourceName: "Natural England — Ramsar Sites (England)",
    fields: ["OBJECTID", "NAME", "CODE", "AREA", "STATUS", "GIS_DATE", "VERSION"],
    nameField: "NAME",
    codeField: "CODE",
    statusField: "STATUS",
    keepStatus: "Listed",
    detailField: "STATUS",
    pageCap: 250,
  },
  awi: {
    service: "Ancient_Woodland_England",
    file: "ancient-woodland.geojson",
    label: "ancient woodland (original inventory)",
    fields: ["OBJECTID", "NAME", "THEME", "THEMNAME", "STATUS", "AREA"],
    themeField: "THEMNAME",
    pageCap: 1000,
  },
  awiRev: {
    service: "Ancient_Woodland_Revised_England",
    file: "ancient-woodland-revised.geojson",
    label: "ancient woodland (revised inventory)",
    fields: ["OBJECTID", "NAME", "THEME", "THEMENAME", "STATUS", "AREA"],
    themeField: "THEMENAME",
    pageCap: 1000,
  },
};

// --- geometry (the house copies, on GeoJSON rings) ---------------

function geojsonPolygons(geometry) {
  if (!geometry) return null;
  const raw =
    geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.type === "MultiPolygon"
        ? geometry.coordinates
        : null;
  if (!raw) throw new Error(`unsupported geometry type: ${geometry.type}`);
  for (const polygon of raw) {
    if (!Array.isArray(polygon) || polygon.length === 0)
      throw new Error("malformed geometry: empty polygon");
    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 4)
        throw new Error("malformed geometry: ring with fewer than 4 points");
      for (const pair of ring) {
        if (
          !Array.isArray(pair) ||
          pair.length < 2 ||
          !Number.isFinite(pair[0]) ||
          !Number.isFinite(pair[1])
        )
          throw new Error("malformed geometry: coordinate is not a finite pair");
      }
    }
  }
  // Rings are held FLAT — a Float64Array of x,y pairs — not as
  // arrays of [x, y] arrays. At national scale the two woodland
  // inventories carry ~30M vertices; pair arrays cost ~70+
  // bytes a vertex and the first live read died at the 2 GB
  // heap limit, while flat storage costs 16 bytes a vertex.
  // Every helper below indexes rings accordingly (point k is
  // ring[2k], ring[2k+1]).
  return raw.map((polygon) =>
    polygon.map((ring) => {
      const flat = new Float64Array(ring.length * 2);
      ring.forEach((pair, i) => {
        flat[2 * i] = pair[0];
        flat[2 * i + 1] = pair[1];
      });
      return flat;
    }),
  );
}

function bboxOf(polygons) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const polygon of polygons)
    for (const ring of polygon)
      for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i];
        const y = ring[i + 1];
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
  return [x0, y0, x1, y1];
}

function ringContains(ring, x, y) {
  let inside = false;
  const points = ring.length / 2;
  for (let i = 0, j = points - 1; i < points; j = i++) {
    const xi = ring[2 * i];
    const yi = ring[2 * i + 1];
    const xj = ring[2 * j];
    const yj = ring[2 * j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polygonsContain(polygons, lng, lat) {
  return polygons.some((polygon) => {
    let inside = false;
    for (const ring of polygon) if (ringContains(ring, lng, lat)) inside = !inside;
    return inside;
  });
}

function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSq = dx * dx + dy * dy;
  let t = lengthSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  const ex = ax + t * dx - px;
  const ey = ay + t * dy - py;
  return Math.sqrt(ex * ex + ey * ey);
}

// Distance from a home to the nearest polygon EDGE, miles —
// zero when the point falls inside. Longitude is scaled by
// cos(latitude); miles are degrees of latitude x 69.05.
function geometryDistanceMiles(polygons, home) {
  if (polygonsContain(polygons, home.lng, home.lat)) return 0;
  const scaleX = Math.cos((home.lat * Math.PI) / 180);
  const px = home.lng * scaleX;
  const py = home.lat;
  let best = Infinity;
  for (const polygon of polygons)
    for (const ring of polygon) {
      const points = ring.length / 2;
      for (let i = 0, j = points - 1; i < points; j = i++) {
        const d = segmentDistance(
          px,
          py,
          ring[2 * j] * scaleX,
          ring[2 * j + 1],
          ring[2 * i] * scaleX,
          ring[2 * i + 1],
        );
        if (d < best) best = d;
      }
    }
  return best * 69.05;
}

// Nearest filed item to a home, with a bounding-box lower bound
// so the ~90k-polygon woodland layer stays cheap to scan: the
// bound is exact-plane, so a skipped polygon can never be the
// nearest.
function nearestEdge(filed, home) {
  const scaleX = Math.cos((home.lat * Math.PI) / 180);
  const px = home.lng * scaleX;
  const py = home.lat;
  let best = null;
  for (const item of filed) {
    if (best && item.bbox) {
      const [x0, y0, x1, y1] = item.bbox;
      const dx = px < x0 * scaleX ? x0 * scaleX - px : px > x1 * scaleX ? px - x1 * scaleX : 0;
      const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
      if (Math.sqrt(dx * dx + dy * dy) * 69.05 >= best.miles) continue;
    }
    const miles = geometryDistanceMiles(item.polygons, home);
    if (!best || miles < best.miles) best = { item, miles };
  }
  return best;
}

function orient(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}
function segmentsCross(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orient(ax, ay, bx, by, cx, cy);
  const o2 = orient(ax, ay, bx, by, dx, dy);
  const o3 = orient(cx, cy, dx, dy, ax, ay);
  const o4 = orient(cx, cy, dx, dy, bx, by);
  return o1 > 0 !== o2 > 0 && o3 > 0 !== o4 > 0;
}
// True when two polygon sets touch or overlap: any boundary
// crossing, or either's first vertex inside the other.
function polygonsIntersect(A, B) {
  for (const pa of A) {
    for (const pb of B) {
      for (const ra of pa)
        for (const rb of pb) {
          const pointsA = ra.length / 2;
          const pointsB = rb.length / 2;
          for (let i = 0; i < pointsA - 1; i++)
            for (let j = 0; j < pointsB - 1; j++)
              if (
                segmentsCross(
                  ra[2 * i],
                  ra[2 * i + 1],
                  ra[2 * i + 2],
                  ra[2 * i + 3],
                  rb[2 * j],
                  rb[2 * j + 1],
                  rb[2 * j + 2],
                  rb[2 * j + 3],
                )
              )
                return true;
        }
    }
  }
  const bRing = B[0][0];
  const aRing = A[0][0];
  if (polygonsContain(A, bRing[0], bRing[1])) return true;
  if (polygonsContain(B, aRing[0], aRing[1])) return true;
  return false;
}

function polygonsToWkt(polygons) {
  const body = polygons
    .map((polygon) => {
      const rings = polygon.map((ring) => {
        const points = [];
        for (let i = 0; i < ring.length; i += 2) points.push(`${ring[i]} ${ring[i + 1]}`);
        return `(${points.join(",")})`;
      });
      return `(${rings.join(",")})`;
    })
    .join(",");
  return `MULTIPOLYGON(${body})`;
}

// --- fetching ------------------------------------------------------

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// BUG-385: a transient fetch failure is retried for up to 30
// minutes (TRANSIENT_RETRY_BUDGET_MS, founder-ordered 27 Nov
// 2026) — the same retry the flood loaders got in BUG-384.
// Past the budget the original error fails the run and it
// waits. The delay caps at the last schedule entry; a test
// may pass delaysMs: [] for instant retries. Non-transient
// failures throw at once (see isTransientFetchError).
async function fetchResponse(
  url,
  what,
  { delaysMs = RETRY_DELAYS_MS, onRetry = null, retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS } = {},
) {
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const response = await fetch(url);
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for ${what}`);
        error.status = response.status;
        throw error;
      }
      return response;
    } catch (error) {
      if (!isTransientFetchError(error)) throw error;
      if (Date.now() - startedAt >= retryBudgetMs) throw error;
      const delay =
        delaysMs.length === 0 ? 0 : delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
      onRetry?.(error, attempt, delay, what);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export async function fetchJson(url, what, opts) {
  // The body read stays outside the retry boundary, so a
  // parse failure fails fast instead of re-requesting.
  return (await fetchResponse(url, what, opts)).json();
}

// --- paging: the count is the contract -------------------------
//
// The same guard pattern as the priority habitats loader (the
// 13 Nov 2026 diagnosis, scratch-nature/PHI-DIAGNOSIS.md):
// ArcGIS reports query failures as an HTTP 200 body carrying
// an `error` member and no `features` member, so a page is
// validated INSIDE the retry boundary — an error envelope, a
// missing features array, a page of the wrong length, or a
// break in OBJECTID order fails the page, the SAME offset is
// re-requested, and after the last attempt the read fails
// loudly rather than ending early or improvising.

function serviceErrorText(body) {
  const error = body?.error;
  if (!error) return null;
  const parts = [
    error.code != null ? `code ${error.code}` : null,
    error.message ?? null,
    ...(Array.isArray(error.details) ? error.details : []),
  ].filter((part) => part !== null && part !== "");
  return parts.length > 0 ? parts.join(": ") : "unknown error";
}

function validateServicePage(page, { spec, want, lastObjectId, offset }) {
  const errorText = serviceErrorText(page);
  if (errorText)
    throw new Error(
      `the ${spec.service} service returned an error for the page at offset ${offset}: ${errorText}`,
    );
  if (!Array.isArray(page?.features))
    throw new Error(`the ${spec.service} page at offset ${offset} carries no features array`);
  if (page.features.length !== want)
    throw new Error(
      `the ${spec.service} page at offset ${offset} returned ${page.features.length} features — the count contract requires exactly ${want}`,
    );
  let previous = lastObjectId;
  for (const feature of page.features) {
    const objectId = feature?.properties?.OBJECTID;
    if (!Number.isFinite(objectId))
      throw new Error(
        `a feature on the ${spec.service} page at offset ${offset} carries no OBJECTID`,
      );
    if (previous !== null && objectId <= previous)
      throw new Error(
        `${spec.service} OBJECTID ordering broke at offset ${offset}: ${objectId} follows ${previous} — the read cannot be trusted`,
      );
    previous = objectId;
  }
  return previous;
}

async function fetchServicePage(
  layerUrl,
  spec,
  offset,
  expected,
  pageSize,
  lastObjectId,
  {
    delaysMs = RETRY_DELAYS_MS,
    onRetry = null,
    retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
    progress = null,
    refetch = null,
  } = {},
) {
  const want = Math.min(pageSize, expected - offset);
  const q = new URLSearchParams({
    where: "1=1",
    outFields: spec.fields.join(","),
    returnGeometry: "true",
    outSR: "4326",
    resultOffset: String(offset),
    resultRecordCount: String(pageSize),
    orderByFields: "OBJECTID",
    f: "geojson",
  });
  // Two retry levels, kept apart (the flood loaders' shape,
  // BUG-384): the fetch retries transient TRANSPORT failures
  // within the 30-minute budget (fetchResponse, BUG-385),
  // while a page whose BODY fails the contract is
  // re-requested in place within the delays budget. The
  // transport call sits OUTSIDE the try: a non-transient
  // fetch failure (a 404, an auth error) is not a bad body
  // and is never re-requested here.
  let lastError = null;
  let lastPage = null;
  for (let attempt = 1; attempt <= delaysMs.length + 1; attempt++) {
    const response = await fetchResponse(`${layerUrl}/query?${q}`, `the ${spec.service} features`, {
      delaysMs,
      onRetry,
      retryBudgetMs,
    });
    try {
      const page = await response.json();
      lastPage = page;
      validateServicePage(page, { spec, want, lastObjectId, offset });
      return page;
    } catch (error) {
      lastError = error;
      if (attempt <= delaysMs.length)
        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt - 1]));
    }
  }
  // BUG-387: the delays budget is spent and the page is still
  // short — one re-fetch, in place, before giving up. The
  // re-fetch goes through fetchResponse, so it carries the
  // BUG-385 transient retry exactly like a first fetch. A page
  // that stays short fails exactly as today (the short-page
  // error below); any other re-fetch failure surfaces as
  // itself.
  const lastReturned = Array.isArray(lastPage?.features) ? lastPage.features.length : 0;
  if (isShortPage({ returned: lastReturned, want, read: offset, expected })) {
    refetch?.note({ startIndex: offset, want, returned: lastReturned });
    let again = null;
    let againError = null;
    try {
      const response = await fetchResponse(
        `${layerUrl}/query?${q}`,
        `the ${spec.service} features`,
        { delaysMs, onRetry, retryBudgetMs },
      );
      again = await response.json();
    } catch (error) {
      againError = error;
    }
    const againReturned = Array.isArray(again?.features) ? again.features.length : 0;
    refetch?.recordRefetch({ startIndex: offset, returned: againReturned });
    progress?.warning({
      what: "short page re-fetched (BUG-387)",
      value: `page at offset ${offset} returned ${formatCount(lastReturned)} of ${formatCount(want)} — re-fetch returned ${formatCount(againReturned)}`,
      threshold: "one re-fetch per short page",
    });
    if (!againError) {
      try {
        validateServicePage(again, { spec, want, lastObjectId, offset });
        return again;
      } catch (error) {
        againError = error;
      }
    }
    if (isShortPage({ returned: againReturned, want, read: offset, expected })) throw lastError;
    throw againError ?? lastError;
  }
  throw lastError;
}

// One service, read as a stream (BUG-195): layer metadata
// (the contract and the data-edit stamp), the service's own
// count (the oracle the paged read must match), then every
// page in OBJECTID order handed to onFeatures (with the
// source date) as it lands — the page is released before
// the next is fetched, so the read never holds the service
// whole.
/**
 * @param {any} spec
 * @param {{ delaysMs?: number[], onFeatures?: ((features: any[], captured: string) => Promise<void>) | null, progress?: import("./progress.mjs").ProgressLogger | null, onHead?: ((head: { sourceDate: string, expected: number | null }) => Promise<{ startOffset: number, lastObjectId: number | null }>) | null, resumeNote?: (() => string) | null }} [options]
 */
export async function readServiceLiveStream(
  spec,
  {
    delaysMs = RETRY_DELAYS_MS,
    onRetry = null,
    retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
    onFeatures = null,
    progress = null,
    // BUG-368: onHead fires the resume decision once the
    // edition and the count are known — it returns the
    // input offset the read starts from (and the OBJECTID
    // order check's seed). resumeNote names the point a
    // failed read resumes from.
    onHead = null,
    resumeNote = null,
  } = {},
) {
  const fetchOpts = { delaysMs, onRetry, retryBudgetMs };
  // BUG-418: the layer id is per-service — SAC serves layer 1
  // (renumbered by Natural England), the rest serve layer 0.
  const layerUrl = `${NE_BASE}/${spec.service}/FeatureServer/${spec.layerId ?? 0}`;
  const meta = await fetchJson(
    `${layerUrl}?f=json`,
    `the ${spec.service} layer metadata`,
    fetchOpts,
  );
  const metaFields = (meta.fields ?? []).map((f) => f.name);
  for (const field of spec.fields) {
    if (!metaFields.includes(field))
      throw new Error(`contract failure: the ${spec.service} layer no longer carries "${field}"`);
  }
  const editMs = meta.editingInfo?.dataLastEditDate;
  if (!editMs) throw new Error(`contract failure: ${spec.service} carries no data-edit date`);
  const sourceDate = new Date(editMs).toISOString().slice(0, 10);
  const pageSize = Math.min(meta.maxRecordCount ?? 2000, spec.pageCap ?? 2000);
  const countBody = await fetchJson(
    `${layerUrl}/query?where=1%3D1&returnCountOnly=true&f=json`,
    `the ${spec.service} count`,
    fetchOpts,
  );
  const countError = serviceErrorText(countBody);
  if (countError) throw new Error(`the ${spec.service} count query failed: ${countError}`);
  const expected = countBody.count;
  if (!Number.isInteger(expected) || expected < 0)
    throw new Error(`contract failure: the ${spec.service} count response carries no count`);
  // BUG-368: the edition + count fire the resume decision —
  // the read starts at the checkpoint's input position.
  const head = (await onHead?.({ sourceDate, expected })) ?? {
    startOffset: 0,
    lastObjectId: null,
  };
  // BUG-265: the paged read is the run's long phase — the
  // service's own count is the total, so the log carries a
  // real percentage, a line every twentieth of the read, a
  // heartbeat, and a warning for a page over 3x the recent
  // average.
  const readTally = progress?.tally({
    label: "read",
    total: expected,
    every: Math.max(1, Math.ceil(expected / 20)),
    unit: "features",
  });
  const readWatch = createBatchWatch();
  const heartbeatEvery = Math.max(1, Math.ceil(expected / 2));
  // BUG-387: the short pages this read met, for the one re-fetch
  // each earns (in fetchServicePage) and the loud log if the read
  // lands short.
  const refetch = createShortPageTracker();
  let read = head.startOffset;
  let offset = head.startOffset;
  let lastObjectId = head.lastObjectId ?? null;
  try {
    while (offset < expected) {
      const started = Date.now();
      const page = await fetchServicePage(
        layerUrl,
        spec,
        offset,
        expected,
        pageSize,
        lastObjectId,
        { ...fetchOpts, progress, refetch },
      );
      if (onFeatures) await onFeatures(page.features, sourceDate);
      lastObjectId = page.features[page.features.length - 1].properties.OBJECTID;
      offset += page.features.length;
      read += page.features.length;
      const { tookMs, averageMs, slow } = readWatch.observe(Date.now() - started);
      readTally?.tick(read);
      progress?.heartbeat({
        stage: `read ${spec.label}`,
        done: read,
        total: expected,
        every: heartbeatEvery,
      });
      if (slow) {
        progress?.warning({
          what: "read page duration",
          value: `page at offset ${offset - page.features.length} took ${formatDuration(tookMs)}`,
          threshold: `3x recent average ${formatDuration(averageMs)}`,
        });
      }
    }
  } catch (err) {
    progress?.failed({
      stage: `read ${spec.label}`,
      filed: read,
      total: expected,
      error: err,
      resume: resumeNote?.() ?? "re-run from scratch (nothing is filed until the swap)",
    });
    // Mark the error so main()'s catch does not print a
    // second failure line for the same read.
    err.progressFailed = true;
    throw err;
  }
  readTally?.finish(read);
  // BUG-387: the read gate — the sanity band stays inline in
  // main(), exactly as before (the fail-closed pin expects its
  // wording there); the read-vs-expected check carries the 1%
  // tolerance after the re-fetch. The tolerance is the ONLY
  // relaxation. The read function hands every feature on, so
  // filed is the read itself here — the filed/geoless
  // reconciliation is judged by the processors' finish() in
  // main().
  const verdict = verifyReadCounts({
    label: spec.service,
    read,
    expected,
    filed: read,
    geoless: 0,
    refetch: refetch.summary(),
  });
  if (verdict.withinTolerance) {
    // LOUD: the progress log line here, and the run summary in
    // main() (via the returned notice) both carry the shortfall
    // — a tolerated short read is never silent.
    progress?.warning({
      what: "read shortfall accepted (BUG-387)",
      value: verdict.notice,
      threshold: "1% after re-fetch",
    });
  }
  return { sourceDate, expected, refetch: refetch.summary(), notice: verdict.notice };
}

// The collecting form over the streaming read: the whole
// service's features in one array — the shape this step
// was built with, kept for small inputs and tests. The
// filing run streams.
/**
 * @param {any} spec
 * @param {{ delaysMs?: number[], onRetry?: ((error: any, attempt: number, delay: number, what: string) => void) | null, retryBudgetMs?: number, progress?: import("./progress.mjs").ProgressLogger | null }} [options]
 */
export async function readServiceLive(
  spec,
  {
    delaysMs = RETRY_DELAYS_MS,
    onRetry = null,
    retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
    progress = null,
  } = {},
) {
  const features = [];
  const { sourceDate, expected, refetch, notice } = await readServiceLiveStream(spec, {
    delaysMs,
    onRetry,
    retryBudgetMs,
    progress,
    onFeatures: async (batch) => {
      features.push(...batch);
    },
  });
  return { features, sourceDate, expected, refetch, notice };
}

// A fixture file too large for one connector push is held as
// numbered parts (<stem>-1.geojson, <stem>-2.geojson, ...) whose
// feature arrays concatenate to the capture, in order. The
// parts stream (BUG-195): each is parsed, handed to
// onFeatures, and released before the next is read — the
// parts are never concatenated into one array.
async function streamFixtureFeatures(fixtureDir, fileName, onFeatures, progress = null) {
  const stem = fileName.replace(/\.geojson$/, "");
  const entries = await readdir(fixtureDir);
  const partNames = entries
    .filter((name) => new RegExp(`^${stem}-\\d+\\.geojson$`).test(name))
    .sort();
  const names = entries.includes(fileName) ? [fileName] : partNames;
  if (names.length === 0) throw new Error(`contract failure: no fixture file for ${fileName}`);
  let count = 0;
  for (const [part, name] of names.entries()) {
    const body = JSON.parse(await readFile(join(fixtureDir, name), "utf8"));
    const features = body.features ?? [];
    count += features.length;
    if (onFeatures) await onFeatures(features);
    // BUG-265: a line per part — the fixture's own part count
    // is the total, with the running feature count.
    progress?.count({
      label: "fixture",
      done: part + 1,
      total: names.length,
      unit: "parts",
      extra: `${formatCount(count)} features read`,
    });
  }
  return count;
}

/**
 * @param {{ file: string, fields: string[] }} spec
 * @param {string} fixtureDir
 * @param {string} captured
 * @param {((features: any[], captured: string) => Promise<void>) | null} onFeatures
 * @param {{ progress?: import("./progress.mjs").ProgressLogger | null, onHead?: ((head: { sourceDate: string, expected: number | null }) => Promise<{ startOffset: number, lastObjectId: number | null }>) | null }} [options]
 */
export async function readServiceFixtureStream(
  spec,
  fixtureDir,
  captured,
  onFeatures,
  { progress = null, onHead = null } = {},
) {
  let fieldChecked = false;
  // BUG-368: the edition fires the resume decision before
  // the first part streams; the read skips the features
  // the checkpoint covers.
  const head = (await onHead?.({ sourceDate: captured, expected: null })) ?? {
    startOffset: 0,
  };
  let skipped = 0;
  const expected = await streamFixtureFeatures(
    fixtureDir,
    spec.file,
    async (features) => {
      if (!fieldChecked && features.length > 0) {
        fieldChecked = true;
        for (const field of spec.fields) {
          if (!(field in (features[0].properties ?? {})))
            throw new Error(
              `contract failure: the ${spec.file} fixture no longer carries "${field}"`,
            );
        }
      }
      const fresh =
        head.startOffset > 0 ? features.slice(Math.max(0, head.startOffset - skipped)) : features;
      skipped += features.length;
      if (fresh.length > 0 && onFeatures) await onFeatures(fresh, captured);
    },
    progress,
  );
  if (expected === 0) throw new Error(`contract failure: the ${spec.file} fixture has no features`);
  return { sourceDate: captured, expected };
}

// Features -> validated items, per batch (BUG-195): the
// read hands the processor one page (or one fixture part)
// at a time. Geometry-less features are counted, never
// filed; malformed geometry is counted across the whole
// read and judged at finish() — the same total, the same
// message, nothing filed.
//
// BUG-368: seed resumes the counters from a checkpoint
// (read, geoless, invalid) and lastObjectId from the last
// feature the killed run consumed, so the resumed run's
// totals and the OBJECTID order check cover the whole read.
/**
 * @param {string} label
 * @param {{ seed?: any }} [options]
 */
export function createFeatureProcessor(label, { seed = null } = {}) {
  let geoless = seed?.geoless ?? 0;
  let invalid = seed?.invalid ?? 0;
  let read = seed?.read ?? 0;
  let lastObjectId = seed?.lastObjectId ?? null;
  return {
    readCount: () => read,
    checkpointState: () => ({ geoless, invalid, lastObjectId }),
    processBatch(raw) {
      read += raw.length;
      const items = [];
      for (const feature of raw) {
        const objectId = feature?.properties?.OBJECTID;
        if (Number.isFinite(objectId)) lastObjectId = objectId;
        let polygons = null;
        try {
          polygons = geojsonPolygons(feature.geometry);
        } catch {
          invalid += 1;
          continue;
        }
        if (polygons === null) {
          geoless += 1;
          continue;
        }
        /** @type {Record<string, unknown>} */
        const props = {};
        for (const [k, v] of Object.entries(feature.properties ?? {}))
          props[k] = typeof v === "string" ? v.trim() : v;
        items.push({ props, polygons, bbox: bboxOf(polygons) });
      }
      return items;
    },
    finish() {
      if (invalid > 0)
        throw new Error(
          `${label}: ${invalid} features carry geometry that does not parse — contract failure, nothing filed`,
        );
      return { read, geoless };
    },
  };
}

// The collecting form over the processor, kept for the
// shape this step was built with (small inputs and tests).
function processFeatures(raw, label) {
  const processor = createFeatureProcessor(label);
  const items = processor.processBatch(raw);
  const { geoless } = processor.finish();
  return { items, geoless };
}

// Statutory layers, per batch: the status filter is what
// "current" means (L3); sites are counted by site code,
// never by rows (L2) — the site set holds codes only.
//
// BUG-368: seed resumes the counters and the site set from
// a checkpoint (the sites rebuild from the staged rows,
// which carry the site code as the reference).
/**
 * @param {any} spec
 * @param {{ seed?: any }} [options]
 */
export function createStatutoryProcessor(spec, { seed = null } = {}) {
  const processor = createFeatureProcessor(spec.label, {
    seed: seed
      ? {
          read: seed.read,
          geoless: seed.geoless,
          invalid: seed.invalid,
          lastObjectId: seed.lastObjectId,
        }
      : null,
  });
  let excluded = seed?.excluded ?? 0;
  let filedCount = seed?.filed ?? 0;
  const sites = new Set(seed?.sites ?? []);
  return {
    readCount: () => processor.readCount(),
    checkpointState: () => ({ excluded, ...processor.checkpointState() }),
    processBatch(raw) {
      const items = processor.processBatch(raw);
      const filed = [];
      for (const item of items) {
        if (spec.keepStatus && item.props[spec.statusField] !== spec.keepStatus) {
          excluded += 1;
          continue;
        }
        filedCount += 1;
        const code = item.props[spec.codeField];
        if (code !== "" && code != null) sites.add(code);
        filed.push(item);
      }
      return filed;
    },
    finish() {
      const { read, geoless } = processor.finish();
      return { read, geoless, excluded, filed: filedCount, sites: sites.size };
    },
  };
}

// The collecting form over the statutory processor: the
// whole raw set in, the whole filed set out.
function processStatutory(raw, spec) {
  const processor = createStatutoryProcessor(spec);
  const filedItems = processor.processBatch(raw);
  const totals = processor.finish();
  return {
    read: totals.read,
    geoless: totals.geoless,
    excluded: totals.excluded,
    filed: filedItems,
    sites: totals.sites,
  };
}

// The merged woodland layer (L1): revised polygons all file;
// an original files only where no revised polygon intersects
// it. Revised candidates are found through a grid over their
// bounding boxes, so the national merge stays cheap.
//
// The merger is the streaming form (BUG-195): it is built
// once over the revised items — the merge substrate, held
// for the whole originals pass — and each original is
// offered as it streams past: offer() returns the item to
// file (tagged with its inventory) or null when the
// revision replaces it, counting the replaced as it goes.
// mergeWoodland below is the collecting form over it, so
// the intersection judgement lives in exactly one place.
//
// BUG-368: seed resumes the replaced count from a
// checkpoint, so a resumed originals read counts the
// replacements the killed run already made.
export function createWoodlandMerger(revItems, { replaced: seedReplaced = 0 } = {}) {
  const CELL = 0.05;
  const grid = new Map();
  const cellKeys = (bbox) => {
    const keys = [];
    for (let cx = Math.floor(bbox[0] / CELL); cx <= Math.floor(bbox[2] / CELL); cx += 1)
      for (let cy = Math.floor(bbox[1] / CELL); cy <= Math.floor(bbox[3] / CELL); cy += 1)
        keys.push(`${cx},${cy}`);
    return keys;
  };
  revItems.forEach((item, idx) => {
    for (const key of cellKeys(item.bbox)) {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(idx);
    }
  });
  let replaced = seedReplaced;
  return {
    replaced: () => replaced,
    revisedFiled: revItems.map((item) => ({ ...item, inventory: "revised inventory" })),
    offer(item) {
      const candidates = new Set();
      for (const key of cellKeys(item.bbox))
        for (const idx of grid.get(key) ?? []) candidates.add(idx);
      const hit = [...candidates].some((idx) => {
        const other = revItems[idx];
        const b = other.bbox;
        if (
          item.bbox[0] > b[2] ||
          item.bbox[2] < b[0] ||
          item.bbox[1] > b[3] ||
          item.bbox[3] < b[1]
        )
          return false;
        return polygonsIntersect(item.polygons, other.polygons);
      });
      if (hit) {
        replaced += 1;
        return null;
      }
      return { ...item, inventory: "original inventory" };
    },
  };
}

export function mergeWoodland(origItems, revItems) {
  const merger = createWoodlandMerger(revItems);
  const filed = [...merger.revisedFiled];
  for (const item of origItems) {
    const kept = merger.offer(item);
    if (kept) filed.push(kept);
  }
  return { filed, replaced: merger.replaced() };
}

function checkGolden(layers) {
  const fails = [];
  const expect = (condition, message) => {
    if (!condition) fails.push(message);
  };
  const { sssi, sac, spa, ramsar, awi } = layers;

  for (const [postcode, home] of Object.entries(HOMES)) {
    for (const [label, filed] of [
      ["SSSI", sssi.filed],
      ["SAC", sac.filed],
      ["SPA", spa.filed],
      ["Ramsar", ramsar.filed],
      ["ancient woodland", awi.filed],
    ]) {
      const inside = filed.filter((item) => polygonsContain(item.polygons, home.lng, home.lat));
      expect(
        inside.length === 0,
        `${postcode}: the point falls inside a ${label} — the golden reads say inside none`,
      );
    }
  }

  const expectNearest = (filed, postcode, nameField, name, miles, tolerance, label) => {
    const best = nearestEdge(filed, HOMES[postcode]);
    expect(
      best && best.item.props[nameField] === name && Math.abs(best.miles - miles) <= tolerance,
      `${postcode}: nearest ${label} should be ${name} at ${miles} mi, got ${
        best ? `${best.item.props[nameField]} at ${best.miles.toFixed(3)} mi` : "none"
      }`,
    );
    return best;
  };
  expectNearest(sssi.filed, "CM3 2JT", "NAME", "Woodham Walter Common SSSI", 2.88, 0.04, "SSSI");
  expectNearest(sssi.filed, "E16 1GN", "NAME", "Gilbert's Pit (Charlton) SSSI", 1.9, 0.04, "SSSI");
  expectNearest(sssi.filed, "KT17 1FH", "NAME", "Stones Road Pond SSSI", 0.67, 0.03, "SSSI");
  const commons = sssi.filed.find((item) => item.props.NAME === "Epsom and Ashtead Commons SSSI");
  expect(
    commons && Math.abs(geometryDistanceMiles(commons.polygons, HOMES["KT17 1FH"]) - 1.79) <= 0.03,
    "Epsom and Ashtead Commons SSSI should sit 1.79 mi from the Epsom flat",
  );
  expectNearest(sac.filed, "CM3 2JT", "SAC_NAME", "Essex Estuaries", 4.36, 0.04, "SAC");
  expectNearest(sac.filed, "E16 1GN", "SAC_NAME", "Epping Forest", 4.07, 0.04, "SAC");
  expectNearest(
    sac.filed,
    "KT17 1FH",
    "SAC_NAME",
    "Mole Gap to Reigate Escarpment",
    5.0,
    0.04,
    "SAC",
  );
  expect(
    sac.filed.every((item) => item.props.STATUS === "Designated"),
    "a non-designated SAC feature was filed — candidates must be excluded, never served (L3)",
  );

  // The stack, as one place with several designations: at
  // Birkdale the nearest SPA and Ramsar are the same named
  // ground at the same distance, filed as two designations.
  const spaBest = nearestEdge(spa.filed, HOMES["CM3 2JT"]);
  const ramBest = nearestEdge(ramsar.filed, HOMES["CM3 2JT"]);
  expect(
    spaBest &&
      ramBest &&
      spaBest.item.props.SPA_NAME === ramBest.item.props.NAME &&
      Math.abs(spaBest.miles - ramBest.miles) < 0.01,
    "the Blackwater SPA and Ramsar nearest Birkdale should be the same named ground at the same distance",
  );
  expectNearest(spa.filed, "E16 1GN", "SPA_NAME", "Lee Valley", 5.19, 0.04, "SPA");
  expectNearest(ramsar.filed, "E16 1GN", "NAME", "Lee Valley", 5.19, 0.04, "Ramsar");
  expectNearest(
    spa.filed,
    "KT17 1FH",
    "SPA_NAME",
    "South West London Waterbodies",
    7.05,
    0.05,
    "SPA",
  );
  expectNearest(
    ramsar.filed,
    "KT17 1FH",
    "NAME",
    "South West London Waterbodies",
    7.05,
    0.05,
    "Ramsar",
  );

  // The merged-woodland pair (L1): each half fails on one of
  // the single-inventory loads.
  const birkdaleWood = nearestEdge(awi.filed, HOMES["CM3 2JT"]);
  expect(
    birkdaleWood &&
      Math.abs(birkdaleWood.miles - 0.39) <= 0.02 &&
      birkdaleWood.item.inventory === "revised inventory" &&
      !birkdaleWood.item.props.NAME,
    `CM3 2JT: nearest merged ancient woodland should be the unnamed revised polygon at 0.39 mi, got ${
      birkdaleWood
        ? `${birkdaleWood.item.props.NAME || "(unnamed)"} (${birkdaleWood.item.inventory}) at ${birkdaleWood.miles.toFixed(3)} mi`
        : "none"
    }`,
  );
  const epsomWood = nearestEdge(awi.filed, HOMES["KT17 1FH"]);
  expect(
    epsomWood &&
      Math.abs(epsomWood.miles - 1.41) <= 0.02 &&
      epsomWood.item.inventory === "original inventory" &&
      !epsomWood.item.props.NAME,
    `KT17 1FH: nearest merged ancient woodland should be the unnamed original polygon at 1.41 mi, got ${
      epsomWood
        ? `${epsomWood.item.props.NAME || "(unnamed)"} (${epsomWood.item.inventory}) at ${epsomWood.miles.toFixed(3)} mi`
        : "none"
    }`,
  );
  const exeterWood = nearestEdge(awi.filed, HOMES["E16 1GN"]);
  expect(
    exeterWood &&
      Math.abs(exeterWood.miles - 2.51) <= 0.03 &&
      exeterWood.item.props.NAME === "Greenwich Park" &&
      exeterWood.item.inventory === "revised inventory",
    "E16 1GN: nearest merged ancient woodland should be Greenwich Park (revised) at 2.51 mi",
  );
  expect(
    awi.replaced > 0,
    "the merge replaced no originals — the revision demonstrably redraws woods (Titbeech among them)",
  );
  if (fails.length > 0) throw new Error(`golden checks failed:\n - ${fails.join("\n - ")}`);
}

// --- filing ------------------------------------------------------------

// Stage, count, swap — streamed (BUG-195, the flood shape),
// with resume support (BUG-368): staging is a PERSISTENT
// table now (migration 0048), and one loader_checkpoint row
// per layer records the last fully staged page, so a killed
// run resumes instead of restarting. beginFiling opens the
// staging table and one resume handle per layer; stageRows
// inserts the filing rows the caller builds per item as it
// streams, in the house chunks of 10 rows; checkpointPage
// flushes the page's tail and checkpoints it; finishFiling
// runs the counts and the swap exactly as the one-shot
// filer did, in its own transaction. The single-edition
// swap's atomicity is unchanged: staging rides outside the
// swap transaction now, and a failed run leaves the last
// good filing serving untouched.
//
// THE RESUME UNITS. Each of the six reads is its own layer
// (sssi, sac, spa, ramsar, awi-rev, awi) with its own
// edition (the service's data-edit date, or the fixture's
// captured date) and its own expected count (the service's
// own count, live; unknown in fixture mode). The resume
// point is the count of features consumed whose staging
// has committed — a checkpoint is written per page, after
// its rows stage, so the interrupted page is simply
// re-read. The checkpoint's state carries the layer's
// scalars (status-excluded, geometry-less, invalid, the
// last OBJECTID consumed; the woodland merge's replaced
// count for the originals layer), so a resumed run's
// counts cover the whole read; the site-code sets rebuild
// from the staged rows (stagedSites), and the golden sift
// rebuilds from the staged rows near the golden homes
// (stagedGoldenItems). The revised woodland inventory —
// the merge substrate — rebuilds from its staged rows
// (stagedLayerItems), never from a re-read of the service.
const LAYER_KEYS = ["sssi", "sac", "spa", "ramsar", "awi-rev", "awi"];

// A staged row, rebuilt as a sift/merge item: the columns
// the filing carries are exactly the ones the golden
// checks and the merger read (name, site code, status or
// hyperlink detail, inventory for woodland).
function stagedRowToItem(row, key) {
  const polygons = geojsonPolygons(JSON.parse(row.geojson));
  const item = { polygons, bbox: bboxOf(polygons) };
  if (key === "awi" || key === "awi-rev") {
    const parts = (row.detail ?? "").split(" · ");
    const objectId = Number((row.source_reference ?? "").replace(/^AWI-R?-/, ""));
    // The inventory is the reference prefix, not a detail
    // segment: a blank theme drops out of the joined detail
    // and would shift the segments.
    item.inventory = (row.source_reference ?? "").startsWith("AWI-R-")
      ? "revised inventory"
      : "original inventory";
    item.props = {
      NAME: row.name,
      OBJECTID: objectId,
      STATUS: parts[0] ?? null,
      THEME: parts[1] ?? null,
    };
    return item;
  }
  const spec = SERVICES[key];
  item.props = {
    [spec.nameField]: row.name,
    [spec.codeField]: row.source_reference,
    [spec.detailField]: row.detail,
  };
  return item;
}

// BUG-430: the layers file as published only up to
// staging — the swap repairs validity (ST_MakeValid, the
// flood loaders' pattern, BUG-421 A2): staged rows are
// scanned for invalid geometry, the ones repair will
// empty are NAMED before the swap (never silently
// dropped), the copy files the repaired shapes, and a
// filed shape that is still invalid fails the run.
/**
 * @param {import("./progress.mjs").ProgressLogger | null} [progress]
 * @param {{ restart?: boolean, client?: any }} [options]
 */
export async function beginFiling(
  progress = null,
  { restart = false, client: injectedClient = null } = {},
) {
  // The client is injectable so the resume tests can file
  // against a fake database; production passes none and a
  // real client is opened as before (BUG-366).
  const client = injectedClient ?? new pg.Client({ connectionString: process.env.DATABASE_URL });
  const ownsClient = !injectedClient;
  if (ownsClient) await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS nature_stage (
         layer text NOT NULL,
         constraint_type text, name text, geom geometry(MultiPolygon, 4326),
         source_reference text, organisation text, quality text, detail text,
         source_name text, source_date date,
         loaded_at timestamptz NOT NULL DEFAULT now(),
         seq bigint NOT NULL, UNIQUE (layer, seq)
       ) TABLESPACE staging_space`,
    );
  } catch (error) {
    if (ownsClient) await client.end().catch(() => {});
    throw error;
  }
  const handles = {};
  for (const key of LAYER_KEYS) {
    handles[key] = createLoaderResume(client, {
      loader: `load-nature-designations-${key}`,
      stageTable: "nature_stage",
      layerColumn: "layer",
      layerValue: key,
      progress,
      restart,
    });
  }
  const CHUNK = 10;
  const pending = [];
  const editions = {};
  const expecteds = {};
  const staged = Object.fromEntries(LAYER_KEYS.map((key) => [key, 0]));
  /** @type {Record<string, { resumed: boolean, reason?: string, checkpoint?: any, prefix?: boolean }>} */
  const resumePreps = {};
  // The failure line's resume note: the last checkpoint
  // written by any layer (prepare seeds it with the
  // resumed checkpoint, checkpointPage advances it).
  let lastNote = "the start (nothing staged yet)";
  async function flushPending(flushTail = false) {
    while (pending.length >= CHUNK || (flushTail && pending.length > 0)) {
      const chunk = pending.splice(0, Math.min(CHUNK, pending.length));
      const key = chunk[0].layer;
      const values = [];
      const params = [];
      const base = handles[key].takeSeq(chunk.length);
      chunk.forEach((row, i) => {
        const b = i * 11;
        values.push(
          `($${b + 1},$${b + 2},$${b + 3},ST_Multi(ST_GeomFromText($${b + 4}, 4326)),$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11})`,
        );
        params.push(
          key,
          row.constraintType,
          row.name,
          row.wkt,
          row.reference,
          ORGANISATION,
          null,
          row.detail,
          row.sourceName,
          row.sourceDate,
          base + i,
        );
      });
      await client.query(
        `INSERT INTO nature_stage (layer, constraint_type, name, geom, source_reference, organisation, quality, detail, source_name, source_date, seq)
         VALUES ${values.join(",")}`,
        params,
      );
      staged[key] += chunk.length;
    }
  }
  return {
    stagedCount: (key) => staged[key],
    resumePrep: (key) => resumePreps[key] ?? { resumed: false },
    resumeNote: () => lastNote,
    // Decide, from the layer's edition and the staged rows,
    // whether this layer's read resumes or starts from zero.
    // Called by the layer's onHead once the read has
    // resolved the edition (and the count, live), before
    // its first page is staged.
    /**
     * @param {string} key
     * @param {string} ed
     * @param {number | null} [exp]
     */
    async prepareLayer(key, ed, exp = null) {
      editions[key] = ed;
      expecteds[key] = exp;
      const prep = await handles[key].prepare({ edition: ed, expected: exp });
      resumePreps[key] = prep;
      if (prep.resumed) {
        staged[key] = prep.checkpoint.filed_count;
        lastNote = handles[key].resumeNote();
      }
      return prep;
    },
    // The staged portion's golden candidates, for rebuilding
    // the sift after a resume — the envelope test mirrors
    // the sift's bbox test, so the rebuilt set is exactly
    // what the live sift would have retained for that
    // portion. Called after prepareLayer, which has already
    // trimmed the staged tail past the checkpoint.
    async stagedGoldenItems(key) {
      const homes = Object.values(HOMES);
      const windowParam = 3 + homes.length * 2;
      const conditions = [];
      const params = [key];
      homes.forEach((home, i) => {
        const base = 3 + i * 2;
        conditions.push(
          `ST_DWithin(ST_Envelope(geom)::geography, ST_SetSRID(ST_MakePoint($${base}, $${base + 1}), 4326)::geography, $${windowParam})`,
        );
        params.push(home.lng, home.lat);
      });
      params.push(GOLDEN_WINDOW_MILES * 1609.344);
      const { rows } = await client.query(
        `SELECT name, source_reference, detail, ST_AsGeoJSON(geom) AS geojson FROM nature_stage WHERE layer = $1 AND (${conditions.join(" OR ")})`,
        params,
      );
      return rows.map((r) => stagedRowToItem(r, key));
    },
    // Every staged row of a layer, in staged order — the
    // merge substrate a resumed woodland read rebuilds
    // from, instead of re-reading the revised service.
    async stagedLayerItems(key) {
      const { rows } = await client.query(
        `SELECT name, source_reference, detail, ST_AsGeoJSON(geom) AS geojson FROM nature_stage WHERE layer = $1 ORDER BY seq`,
        [key],
      );
      return rows.map((r) => stagedRowToItem(r, key));
    },
    // The distinct site codes a layer staged — the site
    // set a resumed statutory read rebuilds from.
    async stagedSites(key) {
      const { rows } = await client.query(
        `SELECT DISTINCT source_reference FROM nature_stage WHERE layer = $1`,
        [key],
      );
      return rows.map((r) => r.source_reference).filter((v) => v !== "" && v != null);
    },
    async stageRows(key, rows) {
      // A chunk never spans layers: a layer's checkpoint
      // flushes its tail before the next layer stages.
      if (pending.length > 0 && pending[0].layer !== key) await flushPending(true);
      for (const row of rows) pending.push({ ...row, layer: key });
      if (pending.length >= CHUNK) await flushPending();
    },
    // Flush the page's tail and checkpoint it: the resume
    // point advances to the features this page consumed.
    // One BUG-204 line per committed page, never per row.
    async checkpointPage(key, { read, state = {} }) {
      await flushPending(true);
      await handles[key].checkpoint({
        edition: editions[key],
        expected: expecteds[key] ?? null,
        nextStartIndex: read,
        read,
        filed: staged[key],
        state,
        unit: "features",
      });
      lastNote = handles[key].resumeNote();
    },
    async finishFiling(expectedCount) {
      try {
        await flushPending(true);
        const stagedRes = await client.query("SELECT count(*)::int AS n FROM nature_stage");
        if (stagedRes.rows[0].n !== expectedCount)
          throw new Error("the staged layer count does not match — rolling back");
        // BUG-390: one progress line per sub-step — the
        // filing previously printed one line and then went
        // silent while the single INSERT...SELECT ran.
        progress?.stage(`filing · staged count verified · ${formatCount(expectedCount)} layers`);
        // BUG-412: the pre-filing disk gate — measure what
        // this filing will cost against the disk before the
        // swap starts. A refusal throws DiskGateRefusal and
        // leaves staging + checkpoint standing; nothing live
        // is touched.
        // One stage table, one transaction — the
        // per-layer handles would each measure only
        // their layer's share, so the gate measures
        // the whole table directly.
        await checkDiskGate(client, {
          stageTable: "nature_stage",
          progress,
          loaderName: "load-nature-designations",
        });
        // BUG-430: the repair result, returned to main() so
        // the run summary names what repair did.
        let invalidCount = 0;
        let emptied = [];
        await client.query("BEGIN");
        try {
          // BUG-430: scan the staged rows for invalid
          // geometry — a source can publish a layer
          // invalid, and the swap repairs validity (the
          // flood loaders' pattern, BUG-421 A2). The scan
          // returns the constraint type + source_reference
          // + name, not just the count — the repair test
          // below needs the set.
          progress?.stage("filing · scanning staged layers for invalid geometry");
          const invalidStaged = await withFilingPulse(
            progress,
            { stage: "filing · scanning staged layers for invalid geometry" },
            () =>
              client.query(
                "SELECT constraint_type, source_reference, name FROM nature_stage WHERE NOT ST_IsValid(geom) ORDER BY constraint_type, source_reference",
              ),
          );
          const invalidRefs = invalidStaged.rows.map((row) => row.source_reference);
          invalidCount = invalidRefs.length;
          progress?.stage(`filing · invalid staged layers · ${formatCount(invalidCount)}`);
          // BUG-430: name the layers validity repair will
          // empty, BEFORE the swap — planning_layers
          // carries no staged seq, so no JOIN after the
          // swap could recover which staged rows emptied.
          // The repair expression runs over the invalid
          // set only, not the whole staged read — a valid
          // shape cannot empty (ST_MakeValid is identity
          // on valid geometry), so the set is exactly the
          // set the INSERT empties, and the set-match
          // guard below still fails the run closed if the
          // naming ever under-names. The expression is
          // identical to the INSERT below (ST_MakeValid is
          // deterministic on the same rows).
          const emptiedRows = await client.query(
            "SELECT constraint_type, source_reference, name FROM nature_stage WHERE source_reference = ANY($1) AND ST_IsEmpty(ST_Multi(ST_CollectionExtract(ST_MakeValid(geom), 3))) ORDER BY constraint_type, source_reference",
            [invalidRefs],
          );
          emptied = emptiedRows.rows.map((row) => ({
            constraintType: row.constraint_type,
            ref: row.source_reference,
            name: row.name,
          }));
          await client.query(
            "DELETE FROM planning_layers WHERE constraint_type IN ('sssi', 'sac', 'spa', 'ramsar', 'ancient_woodland')",
          );
          progress?.stage("filing · live rows deleted");
          progress?.stage(
            `filing · copying ${formatCount(expectedCount)} layers into planning_layers (validity repair)`,
          );
          await withFilingPulse(
            progress,
            {
              stage: `filing · copying ${formatCount(expectedCount)} layers into planning_layers (validity repair)`,
            },
            () =>
              client.query(
                `INSERT INTO planning_layers (constraint_type, name, geom, source_reference, organisation, quality, detail, source_name, source_date, loaded_at)
             SELECT constraint_type, name, ST_Multi(ST_CollectionExtract(ST_MakeValid(geom), 3)), source_reference, organisation, quality, detail, source_name, source_date, loaded_at FROM nature_stage`,
              ),
          );
          progress?.stage(`filing · copy done · ${formatCount(expectedCount)} layers`);
          // The emptied layers were inserted as empty
          // geometries: remove them from the live layer, and
          // prove the removed set is exactly the named set.
          const deletedEmptied = await client.query(
            "DELETE FROM planning_layers WHERE constraint_type IN ('sssi', 'sac', 'spa', 'ramsar', 'ancient_woodland') AND ST_IsEmpty(geom)",
          );
          if (deletedEmptied.rowCount !== emptied.length)
            throw new Error(
              `the emptied-layer set does not match — deleted ${deletedEmptied.rowCount} but ${emptied.length} were named — rolling back`,
            );
          const filedCount = await client.query(
            "SELECT count(*)::int AS n FROM planning_layers WHERE constraint_type IN ('sssi', 'sac', 'spa', 'ramsar', 'ancient_woodland')",
          );
          // Reconciliation accounts for the named empties:
          // filed + emptied == read.
          if (filedCount.rows[0].n !== expectedCount - emptied.length)
            throw new Error(
              `the filed layer count does not match — filed ${filedCount.rows[0].n} + ${emptied.length} emptied != ${expectedCount} expected — rolling back`,
            );
          progress?.stage(
            `filing · filed count verified · ${formatCount(filedCount.rows[0].n)} layers`,
          );
          progress?.stage(`filing · emptied by repair · ${formatCount(emptied.length)} layers`);
          progress?.stage("filing · scanning filed layers for invalid geometry");
          const invalidFiled = await withFilingPulse(
            progress,
            { stage: "filing · scanning filed layers for invalid geometry" },
            () =>
              client.query(
                "SELECT count(*)::int AS n FROM planning_layers WHERE constraint_type IN ('sssi', 'sac', 'spa', 'ramsar', 'ancient_woodland') AND NOT ST_IsValid(geom)",
              ),
          );
          if (invalidFiled.rows[0].n !== 0)
            throw new Error(`${invalidFiled.rows[0].n} filed layers are invalid — rolling back`);
          progress?.stage(`filing · invalid filed layers · ${formatCount(invalidFiled.rows[0].n)}`);
          // LOUD, once: the emptied count lands in the
          // progress log as well as the run summary below —
          // an excluded layer is never silent.
          if (emptied.length > 0) {
            progress?.warning({
              what: "layers emptied by validity repair (BUG-430)",
              value: `${formatCount(emptied.length)} layers (degenerate source shapes) — refs in run summary`,
              threshold: "0 filed silently",
            });
          }
          await client.query("COMMIT");
          progress?.stage(
            `filing · swap committed · ${formatCount(filedCount.rows[0].n)} layers live`,
          );
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        }
        // The run is complete: staging + checkpoints go
        // together, so nothing is left behind for the next
        // edition — and the failure note resets with them.
        for (const key of LAYER_KEYS) await handles[key].clear();
        lastNote = "the start (nothing staged yet)";
        return { invalidCount, emptied };
      } finally {
        if (ownsClient) await client.end().catch(() => {});
      }
    },
    async abortFiling() {
      // The staging + checkpoints STAY: they are the next
      // run's resume point. A run that never prepared a
      // layer leaves whatever a previous run left, and the
      // next run's prepare() validates or discards it.
      if (ownsClient) await client.end().catch(() => {});
    },
  };
}

// The sift window for this loader's golden checks: the
// pinned nearests run to 7.05 miles (the SPA / Ramsar
// nearests at the Epsom flat), beyond the flood loaders'
// 2-mile pins — 8 miles keeps every pinned candidate with
// room to spare while staying a local, dataset-independent
// set.
const GOLDEN_WINDOW_MILES = 8;

export const statutoryRow = (item, spec, sourceDate) => ({
  constraintType: spec.constraintType,
  name: item.props[spec.nameField] || null,
  wkt: polygonsToWkt(item.polygons),
  reference: item.props[spec.codeField] || null,
  detail: item.props[spec.detailField] || null,
  sourceName: spec.sourceName,
  sourceDate,
});

export const woodlandRow = (item, sourceDate) => {
  const spec = item.inventory === "revised inventory" ? SERVICES.awiRev : SERVICES.awi;
  const detailParts = [item.props.STATUS, item.props[spec.themeField], item.inventory].filter(
    (p) => p !== "" && p != null,
  );
  return {
    constraintType: "ancient_woodland",
    name: item.props.NAME || null,
    wkt: polygonsToWkt(item.polygons),
    reference: `${item.inventory === "revised inventory" ? "AWI-R" : "AWI"}-${item.props.OBJECTID}`,
    detail: detailParts.join(" · "),
    sourceName:
      item.inventory === "revised inventory"
        ? "Natural England — Ancient Woodland Inventory, Revised (England)"
        : "Natural England — Ancient Woodland Inventory (England)",
    sourceDate,
  };
};

async function main() {
  const startedAt = Date.now();
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  // BUG-368: resume from the last checkpointed page instead of
  // restarting; with no checkpoint this is a fresh start.
  const restart = args.includes("--restart");
  const fileAt = args.indexOf("--file");
  const fixtureMode = fileAt !== -1;
  const fixtureDir = fixtureMode ? args[fileAt + 1] : null;
  const captured = fixtureMode
    ? JSON.parse(await readFile(join(fixtureDir, "fixture.json"), "utf8")).captured
    : null;

  // BUG-265: one logger for the run's six service reads;
  // currentLayer/filedSoFar name the stage and the filed
  // count a failure line carries.
  const progress = createProgressLogger({ name: "load-nature-designations" });
  let currentLayer = "read";
  let filedSoFar = 0;

  // A filing run streams the reads into persistent staging
  // as they land (BUG-368), so the database check moves
  // ahead of the reads: without DATABASE_URL a filing run
  // now fails before fetching instead of after it.
  // Verify-only never opens the database.
  let filer = null;
  if (!verifyOnly) {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is not set — filing requires a database");
    filer = await beginFiling(progress, { restart });
  }

  const readStream = (key, onFeatures, onHead = null) =>
    fixtureMode
      ? readServiceFixtureStream(SERVICES[key], fixtureDir, captured, onFeatures, {
          progress,
          onHead,
        })
      : readServiceLiveStream(SERVICES[key], {
          onFeatures,
          progress,
          onHead,
          resumeNote: () =>
            filer?.resumeNote() ?? "re-run the loader from the start (nothing is filed)",
        });

  let sssi, sac, spa, ramsar, awi;
  try {
    const loadStatutoryLayer = async (key) => {
      const spec = SERVICES[key];
      currentLayer = spec.label;
      progress.stage(`reading ${spec.label}...`);
      let processor = createStatutoryProcessor(spec);
      const sift = createGoldenSift(HOMES, GOLDEN_WINDOW_MILES);
      // BUG-368: the edition fires the layer's resume
      // decision — the processor and the sift seed from the
      // staged rows, and the read starts at the checkpoint.
      const onHead = async ({ sourceDate, expected }) => {
        if (!filer) return { startOffset: 0, lastObjectId: null };
        const prep = await filer.prepareLayer(key, sourceDate, expected);
        if (!prep.resumed) return { startOffset: 0, lastObjectId: null };
        const cp = prep.checkpoint;
        processor = createStatutoryProcessor(spec, {
          seed: {
            read: cp.read_count,
            filed: cp.filed_count,
            excluded: cp.state?.excluded ?? 0,
            geoless: cp.state?.geoless ?? 0,
            invalid: cp.state?.invalid ?? 0,
            lastObjectId: cp.state?.lastObjectId ?? null,
            sites: await filer.stagedSites(key),
          },
        });
        for (const item of await filer.stagedGoldenItems(key)) sift.offer(item);
        return { startOffset: cp.next_start_index, lastObjectId: cp.state?.lastObjectId ?? null };
      };
      const { sourceDate, notice } = await readStream(
        key,
        async (features, date) => {
          const filed = processor.processBatch(features);
          const rows = [];
          for (const item of filed) {
            sift.offer(item);
            if (filer) rows.push(statutoryRow(item, spec, date));
          }
          if (filer) {
            if (rows.length > 0) await filer.stageRows(key, rows);
            await filer.checkpointPage(key, {
              read: processor.readCount(),
              state: processor.checkpointState(),
            });
          }
        },
        onHead,
      );
      const totals = processor.finish();
      filedSoFar += totals.filed;
      return { ...totals, sourceDate, sifted: sift.items, notice: notice ?? null };
    };
    sssi = await loadStatutoryLayer("sssi");
    sac = await loadStatutoryLayer("sac");
    spa = await loadStatutoryLayer("spa");
    ramsar = await loadStatutoryLayer("ramsar");

    // Ancient woodland (L1): the revised inventory is read
    // first and held — it is the merge substrate — and its
    // filed rows stage as soon as the merger exists; the
    // originals then stream past it, staging only the
    // survivors. The golden sift merges the two sifted
    // inventories with the same merger the collecting form
    // uses; the replaced count the checks judge is the
    // full merge's, accumulated as a scalar.
    //
    // BUG-368: on a resume the revised substrate rebuilds
    // from the staged rows (never a re-read of the
    // service), and only the newly read revised items
    // stage — the staged ones already carry their seqs.
    let revProcessor = createFeatureProcessor(SERVICES.awiRev.label);
    const revSift = createGoldenSift(HOMES, GOLDEN_WINDOW_MILES);
    const revItems = [];
    currentLayer = SERVICES.awiRev.label;
    progress.stage(`reading ${SERVICES.awiRev.label}...`);
    const revOnHead = async ({ sourceDate, expected }) => {
      if (!filer) return { startOffset: 0, lastObjectId: null };
      const prep = await filer.prepareLayer("awi-rev", sourceDate, expected);
      if (!prep.resumed) return { startOffset: 0, lastObjectId: null };
      const cp = prep.checkpoint;
      const staged = await filer.stagedLayerItems("awi-rev");
      revItems.push(...staged);
      for (const item of staged) revSift.offer(item);
      revProcessor = createFeatureProcessor(SERVICES.awiRev.label, {
        seed: {
          read: cp.read_count,
          geoless: cp.state?.geoless ?? 0,
          invalid: cp.state?.invalid ?? 0,
          lastObjectId: cp.state?.lastObjectId ?? null,
        },
      });
      return { startOffset: cp.next_start_index, lastObjectId: cp.state?.lastObjectId ?? null };
    };
    const { notice: revNotice } = await readStream(
      "awiRev",
      async (features, date) => {
        const items = revProcessor.processBatch(features);
        for (const item of items) {
          revItems.push(item);
          revSift.offer(item);
        }
        // The revised rows do not depend on the merger, so
        // they stage per page like the statutory layers —
        // a kill mid-read resumes from the last page, not
        // from the start of the inventory.
        if (filer) {
          if (items.length > 0)
            await filer.stageRows(
              "awi-rev",
              items.map((item) => woodlandRow({ ...item, inventory: "revised inventory" }, date)),
            );
          await filer.checkpointPage("awi-rev", {
            read: revProcessor.readCount(),
            state: revProcessor.checkpointState(),
          });
        }
      },
      revOnHead,
    );
    const revTotals = revProcessor.finish();
    filedSoFar += revItems.length;
    let origProcessor = createFeatureProcessor(SERVICES.awi.label);
    const origSift = createGoldenSift(HOMES, GOLDEN_WINDOW_MILES);
    let origFiled = 0;
    // BUG-368: the merger is built in the originals
    // layer's onHead, once the resume decision has seeded
    // its replaced count.
    let merger = null;
    currentLayer = SERVICES.awi.label;
    progress.stage(`reading ${SERVICES.awi.label}...`);
    const origOnHead = async ({ sourceDate, expected }) => {
      if (!filer) {
        merger = createWoodlandMerger(revItems);
        return { startOffset: 0, lastObjectId: null };
      }
      const prep = await filer.prepareLayer("awi", sourceDate, expected);
      if (!prep.resumed) {
        merger = createWoodlandMerger(revItems);
        return { startOffset: 0, lastObjectId: null };
      }
      const cp = prep.checkpoint;
      merger = createWoodlandMerger(revItems, { replaced: cp.state?.replaced ?? 0 });
      origFiled = cp.filed_count;
      origProcessor = createFeatureProcessor(SERVICES.awi.label, {
        seed: {
          read: cp.read_count,
          geoless: cp.state?.geoless ?? 0,
          invalid: cp.state?.invalid ?? 0,
          lastObjectId: cp.state?.lastObjectId ?? null,
        },
      });
      for (const item of await filer.stagedGoldenItems("awi")) origSift.offer(item);
      return { startOffset: cp.next_start_index, lastObjectId: cp.state?.lastObjectId ?? null };
    };
    const { notice: origNotice } = await readStream(
      "awi",
      async (features, date) => {
        const items = origProcessor.processBatch(features);
        const rows = [];
        for (const item of items) {
          origSift.offer(item);
          const kept = merger.offer(item);
          if (kept) {
            origFiled += 1;
            if (filer) rows.push(woodlandRow(kept, date));
          }
        }
        if (filer) {
          if (rows.length > 0) await filer.stageRows("awi", rows);
          await filer.checkpointPage("awi", {
            read: origProcessor.readCount(),
            state: { ...origProcessor.checkpointState(), replaced: merger.replaced() },
          });
        }
      },
      origOnHead,
    );
    const origTotals = origProcessor.finish();
    filedSoFar += origFiled;
    awi = {
      read: origTotals.read + revTotals.read,
      origRead: origTotals.read,
      revRead: revTotals.read,
      geoless: origTotals.geoless + revTotals.geoless,
      replaced: merger.replaced(),
      filed: revItems.length + origFiled,
      // BUG-387: a tolerated short read on either inventory is
      // carried to the run summary below (null when exact).
      notice: [revNotice, origNotice].filter((notice) => notice != null).join(" · ") || null,
    };

    if (!fixtureMode) {
      const band = (value, lo, hi, what) => {
        if (value < lo || value > hi)
          throw new Error(`sanity failure: ${what} (${value}) is outside the expected band`);
      };
      band(sssi.read, 3900, 4400, "SSSI features read");
      band(sac.read, 1750, 2100, "SAC features read");
      band(sac.sites, 240, 270, "designated SAC sites");
      band(sac.excluded, 1, 200, "candidate SAC features excluded");
      band(spa.read, 950, 1250, "SPA features read");
      band(spa.sites, 80, 96, "SPA sites");
      band(ramsar.read, 1150, 1450, "Ramsar features read");
      band(ramsar.sites, 65, 82, "Ramsar sites");
      band(awi.origRead, 50000, 57500, "original woodland polygons read");
      band(awi.revRead, 40000, 65000, "revised woodland polygons read");
    }
    checkGolden({
      sssi: { filed: sssi.sifted },
      sac: { filed: sac.sifted },
      spa: { filed: spa.sifted },
      ramsar: { filed: ramsar.sifted },
      awi: {
        filed: mergeWoodland(origSift.items, revSift.items).filed,
        replaced: merger.replaced(),
      },
    });
  } catch (error) {
    // A live-read failure already carries its own line from
    // readServiceLiveStream (marked on the error); anything
    // else — a fixture read, a sanity band, a golden check —
    // names the layer being read here. BUG-368: the line
    // carries the resume note, so a failure names the point
    // the next run resumes from.
    if (!error.progressFailed) {
      progress.failed({
        stage: `read ${currentLayer}`,
        filed: filedSoFar,
        error,
        resume: filer
          ? filer.resumeNote()
          : "re-run the loader from the start (nothing is filed until the swap)",
      });
    }
    if (filer) await filer.abortFiling();
    throw error;
  }

  const geoNote = (n) => (n > 0 ? ` · ${formatCount(n)} without geometry counted` : "");
  // BUG-387: a tolerated short read is logged LOUDLY twice —
  // the progress warning fired at the read gate, and the run
  // summary carries the same line here.
  const shortReadNotices = [sssi.notice, sac.notice, spa.notice, ramsar.notice, awi.notice].filter(
    (notice) => notice != null,
  );
  const summary = () =>
    `load-nature-designations · Natural England ArcGIS services · ` +
    `SSSI: ${formatCount(sssi.filed)} features filed · ${formatCount(sssi.sites)} sites (${formatCount(sssi.read)} read${geoNote(sssi.geoless)}) · ` +
    `SAC: ${formatCount(sac.filed)} designated features filed · ${formatCount(sac.sites)} designated sites (${formatCount(sac.read)} read · ${formatCount(sac.excluded)} candidate features excluded${geoNote(sac.geoless)}) · ` +
    `SPA: ${formatCount(spa.filed)} features filed · ${formatCount(spa.sites)} sites (${formatCount(spa.read)} read${geoNote(spa.geoless)}) · ` +
    `Ramsar: ${formatCount(ramsar.filed)} features filed · ${formatCount(ramsar.sites)} sites (${formatCount(ramsar.read)} read${geoNote(ramsar.geoless)}) · ` +
    `ancient woodland: ${formatCount(awi.filed)} filed (${formatCount(awi.origRead)} in the original inventory · ${formatCount(awi.revRead)} in the revised inventory · ${formatCount(awi.replaced)} originals replaced by the revision${geoNote(awi.geoless)})` +
    (shortReadNotices.length > 0 ? ` · ${shortReadNotices.join(" · ")}` : "");

  if (verifyOnly) {
    console.log(`${summary()} · golden homes OK (verify only, nothing filed)`);
    return;
  }

  const totalFiled = sssi.filed + sac.filed + spa.filed + ramsar.filed + awi.filed;
  const activeFiler = filer;
  filer = null;
  progress.stage(
    `swap started — filing ${formatCount(totalFiled)} staged rows into planning_layers`,
  );
  const { invalidCount, emptied } = await activeFiler.finishFiling(totalFiled);
  // BUG-430: the emptied layers are named LOUDLY in the run
  // summary — count plus every constraint type +
  // source_reference + name — so an excluded layer is
  // never silent. They are degenerate source shapes, not
  // real nature designations.
  const emptiedNote =
    emptied.length > 0
      ? ` · ${formatCount(emptied.length)} layers emptied by validity repair (degenerate source shapes, not filed; ${emptied.map((e) => `${e.constraintType} ${e.name} (ref ${e.ref})`).join(", ")})`
      : "";
  console.log(
    `${summary()} · ${formatCount(invalidCount)} invalid geometries made valid${emptiedNote} · golden homes OK · ${Math.round((Date.now() - startedAt) / 1000)}s`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // BUG-412: a gate refusal is not a failure — its own
    // line (no "FAILED") and its own exit code, so the
    // progress watch does not count it toward the resume
    // guard.
    if (isDiskGateRefusal(error)) {
      console.error(`load-nature-designations disk gate refused: ${error.message}`);
      process.exitCode = DISK_GATE_REFUSAL_EXIT_CODE;
      return;
    }
    console.error(
      `load-nature-designations FAILED: ${error.message}${error.cause ? ` (${error.cause.message ?? error.cause})` : ""}`,
    );
    process.exitCode = 1;
  });
}
