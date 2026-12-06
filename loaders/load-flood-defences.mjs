#!/usr/bin/env node
// Recorded flood defences loader (plan step M6.27, decisions
// D49 and D54).
//
// The Environment Agency's AIMS Spatial Flood Defences
// (Approval for Access product AfA345, Open Government
// Licence v3.0) — the register of flood defence assets the
// Agency owns, manages or inspects: embankments, walls,
// engineered and natural high ground, flood gates and the
// rest, each with its filed maintainer and operator
// categories, condition grade, and design / current
// standards of protection. It joins the three filed flood
// layers as the RECORD behind the rivers & sea likelihood
// (which already counts these defences); the brain serves
// it at report depth only, as its own block, never merged
// into a layer.
//
// Access (BUG-418, 6 Dec 2026): the national GeoPackage
// download this loader used to read is DEAD — the Agency
// restructured the catalogue record on 30 Nov 2026 and the
// zip is gone (the file URL 404s). The replacement is the
// Agency's own OGC API Features service for the same
// register (dataset 8e5be50f-d465-11e4-ba9a-f0def148f590,
// collection
// Spatial_Flood_Defences_Including_Standardised_Attributes),
// read page by page exactly like the other five flood
// loaders (the rivers-and-sea read shape). The service
// answers GeoJSON; asking for EPSG:27700 returns British
// National Grid metres, so the whole downstream pipeline —
// the BNG golden sift, the proj4 filing conversion, every
// golden expectation — stays byte-identical.
//
// The edition stamp is the read-start date (BUG-418 ruling
// 1): the service publishes no edition — no dated build
// layer, and the catalogue record's modified date is the
// metadata record's, not the data's, so it is never used.
// The stamp is the calendar date the read started, in the
// publisher's local terms (Europe/London). A resume
// attempted on a later day computes a new edition, the
// checkpoint is discarded, and the run starts from zero
// instead of resuming against a register that has moved on.
//
// Filing (migration 0024): single-edition swap, the flood
// loaders' pattern — read and validate the whole new copy,
// stage it, then DELETE + INSERT inside one transaction, so
// a failed load never overwrites the last good filing.
// Geometries file as published: NO ST_MakeValid (deliberate
// — a line has no area semantics, MakeValid can move or
// split a published line, and serving needs only ST_Distance
// plus the GiST index). Lines failing ST_IsValid are counted
// in the summary line, never dropped, never repaired.
//
// BUG-366 (26 Nov 2026): the read is resumable. Staging is a
// persistent table (migration 0047) and a checkpoint records
// the last fully staged page as the read proceeds (one
// progress line per checkpoint), so a run killed mid-read
// resumes from the checkpoint instead of starting from zero.
// The staged portion's golden candidates are rebuilt from
// the staging table on resume (stagedGoldenRows), so the
// golden checks run over the whole read either way.
// --restart discards the checkpoint and staging and starts
// from zero.
//
//   npm run load:flood-defences -- --restart
//
// THE VOCABULARY CONTRACT (D54, fail-closed): the maintainer
// and operator columns are closed publisher categories —
// organisations and classes, never a person's name. The
// measured register's complete vocabularies (10 maintainer
// values, 9 operator values, condition codes '' / '0'–'5' /
// NULL, 14 asset sub-types) are pinned below, and ANY
// out-of-vocabulary value fails the run and files nothing:
// a future edition that names an individual maintainer
// stops here, at the loader, instead of reaching a report.
// Values are trimmed before matching ('Network Rail '
// carries a trailing space in the file and files trimmed).
// BUG-418 ruling 5: if the first live read finds a NEW
// publisher value, the build updates the pinned vocabulary
// and NAMES the value loudly in the run log and the report;
// it stops instead only when the value looks like garbage
// rather than a real new category.
//
// last_inspection_date files (D54) but is NOT served in V1 —
// the brain's read port does not carry it. The service
// carries it as DD/MM/YYYY text; the loader converts to an
// ISO date and fails the run on any other shape.

import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import proj4 from "proj4";
import {
  createBatchWatch,
  createProgressLogger,
  formatCount,
  formatDuration,
  withFilingPulse,
} from "./progress.mjs";
import {
  FLOOD_RESUME_WINDOW_METRES,
  createFloodResume,
  isTransientFetchError,
  TRANSIENT_RETRY_BUDGET_MS,
} from "./flood-resume.mjs";
import { DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import { createShortPageTracker, isShortPage, verifyReadCounts } from "./read-tolerance.mjs";

export const ITEM = "load-flood-defences";

export const ITEMS_URL =
  "https://environment.data.gov.uk/geoservices/datasets/8e5be50f-d465-11e4-ba9a-f0def148f590/ogc/features/v1/collections/Spatial_Flood_Defences_Including_Standardised_Attributes/items";
export const COLLECTION = "Spatial_Flood_Defences_Including_Standardised_Attributes";
// The CRS asked for on every items request, and the only
// one a page may answer in (BUG-418): British National
// Grid, so the downstream pipeline stays BNG throughout.
export const CRS_27700_URI = "http://www.opengis.net/def/crs/EPSG/0/27700";
export const SOURCE_NAME = "Environment Agency — AIMS Spatial Flood Defences";

// The feature count of the live register, re-measured at
// the BUG-418 build (6 Dec 2026: numberMatched 141,448).
// The live run sanity-checks its read against ±10% of it;
// the band's job is catching a truncated or wrong read,
// not tracking the register's growth — a genuine move
// beyond the band fails loudly for a human to re-baseline,
// the flood loaders' idiom.
export const SNAPSHOT = 141_448;
export const BAND_LOW = Math.floor(SNAPSHOT * 0.9);
export const BAND_HIGH = Math.ceil(SNAPSHOT * 1.1);

// The page size is configurable: FLOOD_PAGE_SIZE, default
// 500, capped at 2000 — an out-of-range value fails the
// run at startup with a clear error instead of fetching.
// Read once at startup; changing it needs a loader
// restart, not a code change. Measured at the BUG-418
// build (6 Dec 2026): a 500-feature page takes ~1s shallow
// and ~1.1s at startIndex 140,000 — deep pages are not
// slow on this collection, so 500 stands.
export const DEFAULT_PAGE_SIZE = 500;
export const MAX_PAGE_SIZE = 2000;
export function pageSizeFromEnv(raw) {
  if (raw === undefined || raw === "") return DEFAULT_PAGE_SIZE;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_SIZE)
    throw new Error(
      `FLOOD_PAGE_SIZE must be a positive integer up to ${MAX_PAGE_SIZE}, got ${JSON.stringify(raw)}`,
    );
  return n;
}
const PAGE = pageSizeFromEnv(process.env.FLOOD_PAGE_SIZE);

// The closed vocabularies, complete as measured over the
// register (trimmed forms). BUG-418 ruling 5: a new
// publisher value found on a live read updates this list
// (named loudly), it never files silently.
export const MAINTAINER_VOCABULARY = [
  "Environment Agency",
  "Internal Drainage Board",
  "Local Authority",
  "Network Rail",
  "Not Maintained",
  "Other Public Body",
  "Private individual, Company or Charity",
  "Transport Authority",
  "Unknown",
  "Water Company",
];
export const OPERATOR_VOCABULARY = [
  "Environment Agency",
  "Internal Drainage Board",
  "Local Authority",
  "Not Maintained",
  "Other Public Body",
  "Private individual, Company or Charity",
  "Transport Authority",
  "Unknown",
  "Water Company",
];
export const SUB_TYPE_VOCABULARY = [
  "Barrier Beach",
  "Beach",
  "Bridge Abutment",
  "Cliff",
  "Demountable Defence",
  "Dunes",
  "Embankment",
  "Engineered High Ground",
  "Flood Gate",
  "Natural High Ground",
  "Promenade",
  "Quay",
  "Spillway",
  "Wall",
];
// The condition codes as filed: '' (no grade recorded — the
// dominant state) and NULL are filed states distinct from
// the recorded grade '0' (Unchecked).
export const CONDITION_VOCABULARY = ["", "0", "1", "2", "3", "4", "5"];

const RADIUS_M = 2 * 1609.344;

// The house British National Grid definition — the same one
// every loader transforms with (load-flood-rivers-sea.mjs):
// the towgs84 datum shift is part of the definition and so
// applies per vertex, in both directions.
const BNG_DEF =
  "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 " +
  "+ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs";
proj4.defs("EPSG:27700", BNG_DEF);
const toBng = (lng, lat) => proj4("EPSG:4326", "EPSG:27700", [lng, lat]);
const toWgs84 = (e, n) => proj4("EPSG:27700", "EPSG:4326", [e, n]);

// The three golden homes (plan D10) — directory points.
const GOLDEN_HOMES = [
  { key: "birkdale", postcode: "CM3 2JT", lat: 51.776176, lng: 0.60387 },
  { key: "exeter", postcode: "E16 1GN", lat: 51.515224, lng: 0.021177 },
  { key: "epsom", postcode: "KT17 1FH", lat: 51.344571, lng: -0.247104 },
];

// The edition stamp (BUG-418 ruling 1): the calendar date
// the read started, in the publisher's local terms
// (Europe/London) — the register as read on that day.
// The date is computed once, at startup, and used for the
// whole run.
export function readStartDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

// ------------------------------------------------------------------
// The GeoJSON intake: service features to raw rows.
// ------------------------------------------------------------------

// A page's crs member names the CRS its coordinates are
// in. The service answers the 27700 request with the URN
// form (urn:ogc:def:crs:EPSG::27700); the HTTP URI form is
// accepted too. Anything else fails the run — BNG metre
// numbers filed as longitude/latitude would be silent
// corruption, and failing loudly beats that.
export function isBngCrs(crs) {
  const name = typeof crs === "string" ? crs : crs?.properties?.name;
  if (typeof name !== "string") return false;
  return /(?:EPSG(?:::|(?:\/0\/)))27700$/.test(name);
}

function isFinitePair(pair) {
  return (
    Array.isArray(pair) && pair.length >= 2 && Number.isFinite(pair[0]) && Number.isFinite(pair[1])
  );
}

function normaliseLines(geometry) {
  if (!geometry) {
    // BUG-418 ruling 4: a feature with no geometry fails
    // the run loudly — the register's lines are the
    // product, and a line that cannot be placed cannot be
    // served at distance.
    throw new Error("a feature carries no geometry — the service's shape changed");
  }
  const coordinates =
    geometry.type === "MultiLineString"
      ? geometry.coordinates
      : geometry.type === "LineString"
        ? [geometry.coordinates]
        : null;
  if (!coordinates)
    throw new Error(`unsupported geometry type: ${geometry.type} — the service's shape changed`);
  for (const line of coordinates) {
    if (!Array.isArray(line) || line.length < 2)
      throw new Error("malformed geometry: a line with fewer than 2 points");
    for (const pair of line)
      if (!isFinitePair(pair))
        throw new Error("malformed geometry: coordinate is not a finite pair");
  }
  return coordinates;
}

// One service feature to the raw row the rest of the loader
// consumes: the published properties verbatim, plus the BNG
// lines. The geometry is normalised here (a bare LineString
// becomes a one-member MultiLineString, as the old
// GeoPackage reader did); the vocabulary contract and the
// filing transform run in processRow, unchanged.
/**
 * @param {any} feature
 * @returns {any}
 */
export function featureToRow(feature) {
  if (!feature || typeof feature !== "object")
    throw new Error("a feature is not an object — the service's shape changed");
  const lines = normaliseLines(feature.geometry);
  return { ...(feature.properties ?? {}), lines };
}

// The staged rows' WKT back to BNG lines, for rebuilding
// the golden statistics from staging on resume: the staged
// WKT is longitude/latitude (lineToWkt converts at filing),
// and the stats run on the BNG plane.
export function wktToBngLines(wkt) {
  if (typeof wkt !== "string" || !wkt.startsWith("MULTILINESTRING((") || !wkt.endsWith("))"))
    throw new Error("a staged defence row carries WKT that is not a MULTILINESTRING");
  const inner = wkt.slice("MULTILINESTRING((".length, -2);
  return inner.split("),(").map((part) =>
    part.split(",").map((pair) => {
      const [lng, lat] = pair.trim().split(/\s+/).map(Number);
      if (!Number.isFinite(lng) || !Number.isFinite(lat))
        throw new Error("a staged defence row carries a WKT coordinate that is not a finite pair");
      return toBng(lng, lat);
    }),
  );
}

// ------------------------------------------------------------------
// The vocabulary contract and the filed-row transform.
// ------------------------------------------------------------------

function trimmed(value) {
  if (value === null || value === undefined) return null;
  return String(value).trim();
}

function requireVocabulary(field, value, vocabulary) {
  if (!vocabulary.includes(value))
    throw new Error(
      `${field} ${JSON.stringify(value)} is outside the closed vocabulary pinned at M6.27 — ` +
        `the run files nothing (a new publisher category, or a person's name where a category belongs, stops here)`,
    );
  return value;
}

// The service carries inspection dates as DD/MM/YYYY text
// (uniform across all populated values measured).
// Anything else is a shape change and fails the run.
export function parseInspectionDate(value) {
  if (value === null || value === undefined || value === "") return null;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(value).trim());
  if (!m)
    throw new Error(
      `last_inspection_date ${JSON.stringify(value)} is not in the published DD/MM/YYYY form — the service's shape changed`,
    );
  const [, dd, mm, yyyy] = m;
  const d = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
  if (
    d.getUTCFullYear() !== Number(yyyy) ||
    d.getUTCMonth() !== Number(mm) - 1 ||
    d.getUTCDate() !== Number(dd)
  )
    throw new Error(`last_inspection_date ${JSON.stringify(value)} is not a real calendar date`);
  return `${yyyy}-${mm}-${dd}`;
}

function lineToWkt(lines) {
  const parts = lines.map(
    (line) =>
      `(${line
        .map(([e, n]) => {
          const [lng, lat] = toWgs84(e, n);
          return `${lng} ${lat}`;
        })
        .join(", ")})`,
  );
  return `MULTILINESTRING(${parts.join(", ")})`;
}

// Validate the contract and transform one raw row into a
// filed row. Throws — filing nothing — on the first breach.
// processRows is the batch form the tests consume; a filing
// run transforms row by row as the read streams (BUG-187),
// through this same function.
/**
 * @param {any} row
 * @returns {any}
 */
export function processRow(row) {
  const maintainer = requireVocabulary(
    "asset_maintainer",
    trimmed(row.asset_maintainer),
    MAINTAINER_VOCABULARY,
  );
  const operator = requireVocabulary(
    "asset_operator",
    trimmed(row.asset_operator),
    OPERATOR_VOCABULARY,
  );
  const subType = requireVocabulary(
    "asset_sub_type",
    trimmed(row.asset_sub_type),
    SUB_TYPE_VOCABULARY,
  );
  const condition =
    row.current_condition === null || row.current_condition === undefined
      ? null
      : requireVocabulary("current_condition", String(row.current_condition), CONDITION_VOCABULARY);
  if (row.asset_id === null || row.asset_id === undefined || String(row.asset_id) === "")
    throw new Error("a feature carries no asset_id — the service's shape changed");
  return {
    assetId: String(row.asset_id),
    assetName: row.asset_name ?? null,
    assetSubType: subType,
    protectionType: row.protection_type ?? null,
    assetMaintainer: maintainer,
    assetOperator: operator,
    currentCondition: condition,
    designSop: row.design_sop ?? null,
    designSopDqf: row.design_sop_dqf ?? null,
    currentSop: row.current_sop ?? null,
    waterCourseName: row.water_course_name ?? null,
    lastInspectionDate: parseInspectionDate(row.last_inspection_date),
    wkt: lineToWkt(row.lines),
  };
}

/**
 * @param {any[]} rows
 * @returns {any[]}
 */
export function processRows(rows) {
  return rows.map((row) => processRow(row));
}

// ------------------------------------------------------------------
// Golden checks — computed on the BNG plane from the raw
// lines, the prep's basis: point-to-segment distances from
// each golden home's directory point. The serving basis
// (PostGIS geography over the transformed lines) is locked
// separately in the brain's golden tests.
// ------------------------------------------------------------------

function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

// The per-home statistics accumulate in one pass
// (BUG-187): offer() each raw row as the read streams and
// only the three homes' counts and nearest defences are
// retained — the same figures homeStats computes over a
// whole in-memory read, which remains as the batch form.
export function createHomeStats() {
  const acc = GOLDEN_HOMES.map((home) => {
    const [hx, hy] = toBng(home.lng, home.lat);
    return {
      home,
      hx,
      hy,
      count: 0,
      nearest:
        /** @type {null | { assetId: string, subType: unknown, watercourse: unknown, metres: number }} */ (
          null
        ),
    };
  });
  return {
    offer(row) {
      for (const stat of acc) {
        let best = Infinity;
        for (const line of row.lines)
          for (let i = 0; i + 1 < line.length; i++)
            best = Math.min(
              best,
              segmentDistance(
                stat.hx,
                stat.hy,
                line[i][0],
                line[i][1],
                line[i + 1][0],
                line[i + 1][1],
              ),
            );
        if (best <= RADIUS_M) {
          stat.count += 1;
          if (!stat.nearest || best < stat.nearest.metres)
            stat.nearest = {
              assetId: String(row.asset_id),
              subType: row.asset_sub_type,
              watercourse: row.water_course_name,
              metres: best,
            };
        }
      }
    },
    result() {
      return acc.map(({ home, count, nearest }) => ({ ...home, count, nearest }));
    },
  };
}

/**
 * @param {any[]} rows
 */
export function homeStats(rows) {
  const acc = createHomeStats();
  for (const row of rows) acc.offer(row);
  return acc.result();
}

// The locked expectations (the prep's verified reads over
// the real register, re-measured live at the BUG-418 build,
// 6 Dec 2026, against the same 834-feature golden window
// the fixture carries — the identical asset set as the
// 13 Nov 2026 file; distances to the printed precision, so
// the tolerance is a rounding guard, not a fudge).
const GOLDEN_EXPECTED = {
  birkdale: {
    count: 26,
    assetId: "73925",
    subType: "Natural High Ground",
    watercourse: "River Ter",
    miles: 0.851,
  },
  exeter: { count: 443, subType: "Wall", watercourse: "River Lea or Lee", miles: 0.579 },
  epsom: {
    count: 52,
    assetId: "80375",
    subType: "Natural High Ground",
    watercourse: "Hogsmill River",
    miles: 0.429,
  },
};

function assertGoldenStats(stats) {
  for (const stat of stats) {
    const want = GOLDEN_EXPECTED[stat.key];
    const fail = (msg) => {
      throw new Error(`golden check failed for ${stat.postcode}: ${msg}`);
    };
    if (stat.count !== want.count)
      fail(`expected ${want.count} defences within 2 miles, read ${stat.count}`);
    if (!stat.nearest) fail("no nearest defence read");
    if (want.assetId && stat.nearest.assetId !== want.assetId)
      fail(`nearest asset is ${stat.nearest.assetId}, expected ${want.assetId}`);
    if (stat.nearest.subType !== want.subType)
      fail(`nearest is a ${stat.nearest.subType}, expected ${want.subType}`);
    if (stat.nearest.watercourse !== want.watercourse)
      fail(`nearest watercourse is ${stat.nearest.watercourse}, expected ${want.watercourse}`);
    const miles = stat.nearest.metres / 1609.344;
    if (Math.abs(miles - want.miles) > 0.002)
      fail(`nearest is ${miles.toFixed(3)} miles away, expected ${want.miles}`);
  }
}

/**
 * @param {any[]} rows
 */
export function checkGoldens(rows) {
  assertGoldenStats(homeStats(rows));
}

// ------------------------------------------------------------------
// Filing: the staged single-edition swap.
// ------------------------------------------------------------------

// The staged swap, fed as a stream (BUG-187), filed from
// persistent staging (BUG-366): the filer opens the resume
// handle; there is NO long transaction any more — each
// staging flush commits as it lands, and the checkpoint
// (last fully staged page + running totals) commits with
// it, so a killed run's staged rows survive. addRow buffers
// filed rows into bounded multi-row inserts (100 at a time),
// and every staged row carries seq, its ordinal in the
// read, so re-staging a row is a no-op (ON CONFLICT DO
// NOTHING). prepare() decides resume vs fresh start from
// the service count (expected) and the checkpoint; the read
// loop checkpoints after every page (flush() then
// checkpoint()), so a kill after a checkpoint loses at
// most the page in flight. finish runs the staged count,
// the swap and the invalid count in its own transaction,
// exactly as before, then clears the staging rows and the
// checkpoint. fileDefences keeps the one-shot shape over
// the same filer, so the two paths file identical stage
// content by construction.
const DEFENCES_LAYER_TYPE = "flood_defences";

export async function createDefencesFiler(
  client,
  edition,
  { progress = null, restart = false, diskGate = null } = {},
) {
  const resume = createFloodResume(client, {
    loader: ITEM,
    layerType: DEFENCES_LAYER_TYPE,
    stageTable: "flood_defences_stage",
    liveTable: "flood_defences",
    progress,
    restart,
    diskGate,
  });
  const pending = [];
  // The filed count of the checkpoint this run resumed
  // from — the staged-golden rebuild is capped at it, so
  // rows flushed past the checkpoint are never returned
  // twice.
  let resumedFiledCount = null;
  async function flush() {
    if (pending.length === 0) return;
    // Seqs are assigned at flush time, so the counter only
    // advances for rows actually inserted — and on resume it
    // is seeded from the checkpoint, so a re-staged row
    // reuses exactly the seq it already carries.
    const seqBase = resume.takeSeq(pending.length);
    const values = [];
    const params = [];
    pending.forEach((row, i) => {
      const base = i * 15;
      values.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15})`,
      );
      params.push(
        DEFENCES_LAYER_TYPE,
        row.assetId,
        row.assetName,
        row.assetSubType,
        row.protectionType,
        row.assetMaintainer,
        row.assetOperator,
        row.currentCondition,
        row.designSop,
        row.designSopDqf,
        row.currentSop,
        row.waterCourseName,
        row.lastInspectionDate,
        row.wkt,
        seqBase + i,
      );
    });
    await client.query(
      `
      INSERT INTO flood_defences_stage (
        layer_type, asset_id, asset_name, asset_sub_type, protection_type,
        asset_maintainer, asset_operator, current_condition,
        design_sop, design_sop_dqf, current_sop, water_course_name,
        last_inspection_date, wkt, seq
      ) VALUES ${values.join(",")} ON CONFLICT (layer_type, seq) DO NOTHING`,
      params,
    );
    pending.length = 0;
  }
  return {
    // Decide resume vs fresh start from the service count
    // and the checkpoint.
    async prepare({ expected: expectedCount }) {
      const prepared = await resume.prepare({ edition, expected: expectedCount });
      resumedFiledCount = prepared.resumed ? prepared.checkpoint.filed_count : null;
      return prepared;
    },
    resumeNote() {
      return resume.resumeNote();
    },
    async addRow(row) {
      pending.push(row);
      if (pending.length >= 100) await flush();
    },
    // Flush the buffered tail (BUG-382: the tail must be
    // durable before the read loop checkpoints the page it
    // closes — the checkpoint's filed count names rows
    // that are staged, not rows still buffered here).
    async flush() {
      await flush();
    },
    // Checkpoint a fully staged page — one line per page,
    // the visible save. The read loop calls this after
    // flush(), so the checkpoint always sits on a page
    // boundary and the interrupted page is simply re-read.
    async checkpoint({ expected, nextStartIndex, totals }) {
      return resume.checkpoint({ edition, expected, nextStartIndex, totals, unit: "features" });
    },
    // The staged portion's golden candidates, for
    // rebuilding the statistics accumulator after a resume.
    // One query over the three golden homes: a staged row
    // is returned when its bounding box comes within the
    // golden window of any home — the same envelope test
    // the flood loaders' stagedGoldenRows uses, so the
    // rebuilt set is exactly what the live read would have
    // retained for that portion. Only the CHECKPOINTED
    // prefix is returned (seq < filedCount): rows flushed
    // past the checkpoint — the interrupted page's staged
    // chunks — are re-read and re-offered by the resumed
    // run, so returning them here would duplicate them in
    // the statistics and inflate the golden counts.
    async stagedGoldenRows() {
      if (resumedFiledCount === null || resumedFiledCount === 0) return [];
      const conditions = [];
      const params = [DEFENCES_LAYER_TYPE, resumedFiledCount];
      GOLDEN_HOMES.forEach((home, i) => {
        const base = 3 + i * 2;
        conditions.push(
          `ST_DWithin(ST_Envelope(ST_GeomFromText(wkt, 4326))::geography, ST_SetSRID(ST_MakePoint($${base}, $${base + 1}), 4326)::geography, $${3 + GOLDEN_HOMES.length * 2})`,
        );
        params.push(home.lng, home.lat);
      });
      params.push(FLOOD_RESUME_WINDOW_METRES);
      const { rows } = await client.query(
        `SELECT asset_id, asset_sub_type, water_course_name, wkt FROM flood_defences_stage
          WHERE layer_type = $1 AND seq < $2 AND (${conditions.join(" OR ")})`,
        params,
      );
      return rows.map((row) => ({
        asset_id: row.asset_id,
        asset_sub_type: row.asset_sub_type,
        water_course_name: row.water_course_name,
        lines: wktToBngLines(row.wkt),
      }));
    },
    async finish(expectedCount) {
      try {
        await flush();
        // BUG-412: the pre-filing disk gate — before the swap
        // transaction starts, so a refusal leaves staging,
        // checkpoint and live all untouched.
        await resume.checkDiskGate();
        await client.query("BEGIN");
        const stagedRows = await client.query(
          "SELECT count(*)::int AS n FROM flood_defences_stage WHERE layer_type = $1",
          [DEFENCES_LAYER_TYPE],
        );
        if (stagedRows.rows[0].n !== expectedCount)
          throw new Error(
            `staged ${stagedRows.rows[0].n} of ${expectedCount} defences — refusing to swap`,
          );
        // BUG-390: one progress line per sub-step — the
        // filing previously printed one line and then went
        // silent while the single INSERT...SELECT ran.
        progress?.stage(`filing · staged count verified · ${formatCount(expectedCount)} defences`);
        await client.query("DELETE FROM flood_defences");
        progress?.stage("filing · live rows deleted");
        progress?.stage(
          `filing · copying ${formatCount(expectedCount)} defences into flood_defences`,
        );
        await withFilingPulse(
          progress,
          {
            stage: `filing · copying ${formatCount(expectedCount)} defences into flood_defences`,
          },
          () =>
            client.query(
              `
        INSERT INTO flood_defences (
          asset_id, asset_name, asset_sub_type, protection_type,
          asset_maintainer, asset_operator, current_condition,
          design_sop, design_sop_dqf, current_sop, water_course_name,
          last_inspection_date, geom, source_name, source_date
        )
        SELECT asset_id, asset_name, asset_sub_type, protection_type,
               asset_maintainer, asset_operator, current_condition,
               design_sop, design_sop_dqf, current_sop, water_course_name,
               last_inspection_date,
               ST_GeomFromText(wkt, 4326)::geometry(MultiLineString, 4326),
               $2, $3
          FROM flood_defences_stage WHERE layer_type = $1
      `,
              [DEFENCES_LAYER_TYPE, SOURCE_NAME, edition],
            ),
        );
        progress?.stage(`filing · copy done · ${formatCount(expectedCount)} defences`);
        // Lines file as published (no ST_MakeValid — see the
        // header); invalid lines are counted, never dropped.
        const invalid = await client.query(
          "SELECT count(*)::int AS n FROM flood_defences WHERE geom IS NOT NULL AND NOT ST_IsValid(geom)",
        );
        progress?.stage(`filing · invalid filed defences · ${formatCount(invalid.rows[0].n)}`);
        await client.query("COMMIT");
        progress?.stage(`filing · swap committed · ${formatCount(expectedCount)} defences live`);
        // The swap landed: clear the staging rows and the
        // checkpoint, so nothing of this run is left behind.
        await resume.clear();
        return invalid.rows[0].n;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    },
    async abort() {
      // No long transaction any more, so there is nothing to
      // roll back: the staging rows and the checkpoint stay
      // in place, and the next run resumes from them
      // (BUG-366). The client belongs to main(), so it is
      // not ended here.
    },
  };
}

export async function fileDefences(
  client,
  rows,
  edition,
  { progress = null, restart = false } = {},
) {
  const filer = await createDefencesFiler(client, edition, { progress, restart });
  try {
    const prepared = await filer.prepare({ expected: rows.length });
    const resumeFrom = prepared.resumed ? prepared.checkpoint.next_start_index : 0;
    for (let i = 0; i < rows.length; i++) {
      if (i < resumeFrom) continue;
      await filer.addRow(rows[i]);
    }
    return await filer.finish(rows.length);
  } catch (error) {
    await filer.abort();
    throw error;
  }
}

// ------------------------------------------------------------------
// Fetching: the OGC paged read (the rivers-and-sea shape).
// ------------------------------------------------------------------

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// BUG-384: a transient fetch failure is retried for up to 30
// minutes (TRANSIENT_RETRY_BUDGET_MS, founder-ordered 27 Nov
// 2026) — the old 5-attempt budget died after ~3 minutes of
// connect timeouts (BUG-381) and took a 5-hour read with it.
// Past the budget the original error fails the run and it
// waits. The delay caps at the last schedule entry; a test
// may pass delaysMs: [] for instant retries. Non-transient
// failures throw at once (see isTransientFetchError):
// retrying them cannot help.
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
      // BUG-384 cap: 30 minutes of retrying, then the run
      // dies with the original error and waits (founder's
      // rule) — a dead service never parks it forever.
      if (Date.now() - startedAt >= retryBudgetMs) throw error;
      const delay =
        delaysMs.length === 0 ? 0 : delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
      onRetry?.(error, attempt, delay, what);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
async function fetchJson(url, what, opts) {
  return (await fetchResponse(url, what, opts)).json();
}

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

// One items page, fetched and judged (the guard pattern the
// 13 Nov 2026 PHI diagnosis set: a body the service failed
// with must never read as a page of data — above all, never
// as an empty page that ends the read). Two retry levels,
// kept apart: the fetch retries transient TRANSPORT failures
// within the 30-minute retry budget (fetchResponse,
// BUG-384), while a page whose BODY fails the contract is
// re-requested in place within the delays budget — a single
// glitched page must not kill the run, and a page that stays
// bad past the budget fails loudly and files nothing. The
// transport call sits OUTSIDE the try: a non-transient fetch
// failure (a 404, an auth error) is not a bad body and is
// never re-requested here. The count oracle must be
// restated, the page must answer in EPSG:27700, the
// features member must be an array, and an empty page while
// the count says more remain is a failed page.
export async function fetchDefencesPage(
  startIndex,
  expected,
  read,
  pageSize,
  delaysMs = RETRY_DELAYS_MS,
  onRetry = null,
  retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
) {
  let lastError = null;
  for (let attempt = 1; attempt <= delaysMs.length + 1; attempt++) {
    const response = await fetchResponse(
      `${ITEMS_URL}?limit=${pageSize}&startIndex=${startIndex}&f=json&crs=${encodeURIComponent(CRS_27700_URI)}`,
      "the flood defences features",
      { delaysMs, onRetry, retryBudgetMs },
    );
    try {
      const page = await response.json();
      const errorText = serviceErrorText(page);
      if (errorText)
        throw new Error(
          `the flood defences service returned an error for the page at startIndex ${startIndex}: ${errorText}`,
        );
      if (page?.numberMatched !== expected)
        throw new Error(
          `contract failure: the flood defences count moved mid-read (${expected} -> ${page?.numberMatched}) — nothing filed`,
        );
      if (!isBngCrs(page?.crs))
        throw new Error(
          `contract failure: the flood defences page at startIndex ${startIndex} does not answer in EPSG:27700 (crs ${JSON.stringify(page?.crs ?? null)}) — nothing filed`,
        );
      if (!Array.isArray(page.features))
        throw new Error(
          `the flood defences service returned an error for the page at startIndex ${startIndex} carries no features array`,
        );
      if (page.features.length === 0)
        throw new Error(`flood defences: paging stopped at ${read} of ${expected} features`);
      return page;
    } catch (error) {
      lastError = error;
      if (attempt <= delaysMs.length)
        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt - 1]));
    }
  }
  throw lastError;
}

// The whole collection, read by paging: the unfiltered
// numberMatched is the oracle, every page must restate it,
// and the read must reconcile exactly or file nothing.
// Pages are processed as they land, so the raw GeoJSON of a
// page is released before the next arrives.
//
// Streaming (BUG-187): with an onRows sink, each page's
// filed rows are handed to the sink as they land and only
// the golden statistics are retained; the totals accumulate
// as scalars either way. Without a sink the read returns
// every filed row, as it always did — the shape the paging
// tests pin (fixture scale only; a national read always
// passes a sink, so the whole register is never held in
// memory). The vocabulary contract is enforced on every row
// either way — a breach fails the run before anything is
// filed past the page it lands on.
/**
 * @param {{ delaysMs?: number[], retryBudgetMs?: number, onRows?: ((rows: any[]) => Promise<void>) | null, progress?: import("./progress.mjs").ProgressLogger | null, resume?: any, pageSize?: number, edition?: string }} [options]
 */
export async function readLive({
  delaysMs = RETRY_DELAYS_MS,
  retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
  onRows = null,
  progress = null,
  resume = null,
  pageSize = PAGE,
  edition = readStartDate(),
} = {}) {
  // BUG-384: a fetch retry earns a visible warning line, so a
  // run parked on a down service shows in the log instead of
  // looking stalled.
  const onRetry = (error, attempt, delay, what) =>
    progress?.warning({
      what: "fetch retry",
      value: `${what} attempt ${attempt} failed (${String(error?.message ?? error).split(/\r?\n/)[0]})`,
      threshold: `retrying in ${formatDuration(delay)}`,
    });
  const first = await fetchJson(`${ITEMS_URL}?limit=1&f=json`, "the flood defences count", {
    delaysMs,
    onRetry,
    retryBudgetMs,
  });
  const expected = first.numberMatched;
  if (!Number.isInteger(expected) || expected <= 0)
    throw new Error("contract failure: the flood defences items response carries no numberMatched");
  // BUG-366: resume — a checkpoint for this loader, edition
  // and count lets the read pick up where a killed run
  // stopped instead of starting from zero. The totals seed
  // from the checkpoint, so every feature counts once across
  // the two runs.
  let startIndex = 0;
  let resumed = null;
  if (resume) {
    resumed = await resume.prepare({ expected });
    if (resumed.resumed) startIndex = resumed.checkpoint.next_start_index;
  }
  let read = resumed?.resumed ? resumed.checkpoint.read_count : 0;
  let filed = resumed?.resumed ? resumed.checkpoint.filed_count : 0;
  // BUG-204: the paged read is the run's long phase — the
  // service's own count is the total, so the log carries a
  // real percentage, a line every twentieth of the read.
  const readTally = progress?.tally({
    label: "read",
    total: expected,
    every: Math.max(1, Math.ceil(expected / 20)),
    unit: "features",
  });
  const stats = createHomeStats();
  if (resumed?.resumed) {
    // The staged portion's golden candidates, rebuilt from
    // the staging table — the statistics in this process
    // only ever see the portion read after the resume
    // point, and the golden checks at the end run over the
    // whole read either way.
    for (const row of await resume.stagedGoldenRows()) stats.offer(row);
  }
  const rows = [];
  // BUG-248: the paged read is the run's long phase — a
  // heartbeat every half of the read or 15 minutes, and a
  // warning for a page that takes more than 3x the recent
  // average. The fixture read is not wired: it is local,
  // fast, and its line count is pinned by test.
  const readWatch = createBatchWatch();
  const heartbeatEvery = Math.max(1, Math.ceil(expected / 2));
  // BUG-387: the short pages this read met, for the one
  // re-fetch each earns (below) and the loud log if the read
  // lands short.
  const refetch = createShortPageTracker();
  while (read < expected) {
    const started = Date.now();
    const page = await fetchDefencesPage(
      startIndex,
      expected,
      read,
      pageSize,
      delaysMs,
      onRetry,
      retryBudgetMs,
    );
    let batch = page.features;
    // BUG-387: a page that comes back short — fewer features
    // than asked for while more remain — is re-requested
    // ONCE, in place, before it is staged. The re-fetch goes
    // through the same fetch function, so it carries the
    // BUG-384 transient retry; the fuller of the two pages
    // is the one staged.
    const want = Math.min(pageSize, expected - startIndex);
    if (isShortPage({ returned: batch.length, want, read, expected })) {
      refetch.note({ startIndex, want, returned: batch.length });
      const again = await fetchDefencesPage(
        startIndex,
        expected,
        read,
        pageSize,
        delaysMs,
        onRetry,
        retryBudgetMs,
      );
      refetch.recordRefetch({ startIndex, returned: again.features.length });
      progress?.warning({
        what: "short page re-fetched (BUG-387)",
        value: `page at startIndex ${startIndex} returned ${formatCount(batch.length)} of ${formatCount(want)} — re-fetch returned ${formatCount(again.features.length)}`,
        threshold: "one re-fetch per short page",
      });
      if (again.features.length > batch.length) batch = again.features;
    }
    const filedBatch = [];
    for (const feature of batch) {
      const raw = featureToRow(feature);
      stats.offer(raw);
      filedBatch.push(processRow(raw));
    }
    read += batch.length;
    filed += filedBatch.length;
    const { tookMs, averageMs, slow } = readWatch.observe(Date.now() - started);
    readTally?.tick(read);
    progress?.heartbeat({
      stage: "read",
      done: read,
      total: expected,
      every: heartbeatEvery,
    });
    if (slow) {
      progress?.warning({
        what: "read page duration",
        value: `page at startIndex ${startIndex} took ${formatDuration(tookMs)}`,
        threshold: `3x recent average ${formatDuration(averageMs)}`,
      });
    }
    if (onRows) {
      await onRows(filedBatch, edition);
    } else {
      rows.push(...filedBatch);
    }
    startIndex += batch.length;
    // BUG-366: the page is staged now — flush the tail and
    // checkpoint it, so a kill after this line loses at most
    // the page in flight. The line the checkpoint writes is
    // the visible save.
    if (resume) {
      await resume.flush();
      await resume.checkpoint({
        expected,
        nextStartIndex: startIndex,
        totals: { read, filed, geoless: 0, perLabel: {} },
      });
    }
  }
  readTally?.finish(read);
  return {
    rows,
    homeStats: stats.result(),
    filed,
    geoless: 0,
    perLabel: {},
    read,
    expected,
    edition,
    captured: null,
    refetch: refetch.summary(),
  };
}

// ------------------------------------------------------------------
// The fixture read.
// ------------------------------------------------------------------

// A fixture file too large for one connector push is held as
// numbered parts (<stem>-1.geojson, <stem>-2.geojson, ...)
// whose feature arrays concatenate to the capture, in order.
async function fixturePartNames(fixtureDir, fileName) {
  const stem = fileName.replace(/\.geojson$/, "");
  const entries = await readdir(fixtureDir);
  const partNames = entries
    .filter((name) => new RegExp(`^${stem}-\\d+\\.geojson$`).test(name))
    .sort();
  const names = entries.includes(fileName) ? [fileName] : partNames;
  if (names.length === 0) throw new Error(`contract failure: no fixture file for ${fileName}`);
  return names;
}

// The fixture's capture stamp: the edition is the capture
// date (the read-start-date form), the date the loader
// files as the source date in fixture mode.
export async function readFixtureMeta(fixtureDir) {
  const stamp = JSON.parse(await readFile(join(fixtureDir, "fixture.json"), "utf8"));
  if (!stamp.edition)
    throw new Error("contract failure: the flood defences fixture carries no edition stamp");
  return stamp;
}

// The fixture read streams like the live read: one part at
// a time is parsed, processed and handed to the sink, then
// released — the parts' feature arrays are never
// concatenated in memory. The totals and the golden
// statistics are the same as the live read's.
/**
 * @param {string} fixtureDir
 * @param {{ onRows?: ((rows: any[]) => Promise<void>) | null, progress?: import("./progress.mjs").ProgressLogger | null, resume?: any }} [options]
 */
export async function readFixture(
  fixtureDir,
  { onRows = null, progress = null, resume = null } = {},
) {
  const stamp = await readFixtureMeta(fixtureDir);
  const names = await fixturePartNames(fixtureDir, "flood-defences.geojson");
  // BUG-366: the fixture's total feature count, counted
  // upfront (one parse per part — fixtures are small) so a
  // checkpoint can be validated against it exactly as a live
  // count is.
  let fixtureTotal = 0;
  for (const name of names) {
    const body = JSON.parse(await readFile(join(fixtureDir, name), "utf8"));
    fixtureTotal += (body.features ?? []).length;
  }
  let resumed = null;
  if (resume) {
    resumed = await resume.prepare({ expected: fixtureTotal });
  }
  let read = resumed?.resumed ? resumed.checkpoint.read_count : 0;
  let filed = resumed?.resumed ? resumed.checkpoint.filed_count : 0;
  const stats = createHomeStats();
  if (resumed?.resumed) {
    for (const row of await resume.stagedGoldenRows()) stats.offer(row);
  }
  const rows = [];
  // Features already staged by the run this resumes,
  // counted off part by part: whole parts at or before the
  // checkpoint are skipped (their rows stand), the
  // interrupted part is re-read from its start and
  // re-staged idempotently.
  let skipped = 0;
  const resumeFrom = resumed?.resumed ? resumed.checkpoint.read_count : 0;
  for (const [part, name] of names.entries()) {
    const body = JSON.parse(await readFile(join(fixtureDir, name), "utf8"));
    if (!isBngCrs(body?.crs))
      throw new Error(
        `contract failure: the flood defences fixture part ${name} does not answer in EPSG:27700 (crs ${JSON.stringify(body?.crs ?? null)}) — nothing filed`,
      );
    const features = body.features ?? [];
    if (skipped + features.length <= resumeFrom) {
      skipped += features.length;
      continue;
    }
    const filedBatch = [];
    for (const feature of features) {
      const raw = featureToRow(feature);
      stats.offer(raw);
      filedBatch.push(processRow(raw));
    }
    read += features.length;
    filed += filedBatch.length;
    if (onRows) {
      await onRows(filedBatch, stamp.edition);
    } else {
      rows.push(...filedBatch);
    }
    // BUG-204: a line per part — the fixture's own part
    // count is the total, with the running feature count.
    progress?.count({
      label: "fixture",
      done: part + 1,
      total: names.length,
      unit: "parts",
      extra: `${formatCount(read)} features read`,
    });
    // BUG-366: the part is staged now — checkpoint it.
    if (resume) {
      await resume.flush();
      await resume.checkpoint({
        expected: fixtureTotal,
        nextStartIndex: read,
        totals: { read, filed, geoless: 0, perLabel: {} },
      });
    }
  }
  if (read === 0) throw new Error("contract failure: the flood defences fixture is empty");
  return {
    rows,
    homeStats: stats.result(),
    filed,
    geoless: 0,
    perLabel: {},
    read,
    expected: fixtureTotal,
    edition: stamp.edition,
    captured: stamp.captured ?? null,
    refetch: null, // a fixture read has no pages to re-fetch (BUG-387)
  };
}

async function main() {
  const startedAt = Date.now();
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  const restart = args.includes("--restart");
  const fileAt = args.indexOf("--file");
  const fixtureMode = fileAt !== -1;
  const fixtureDir = fixtureMode ? args[fileAt + 1] : null;
  // BUG-265: one logger for the run — the read tally and the
  // filing marker below.
  const progress = createProgressLogger({ name: "load-flood-defences" });

  // The edition is the read-start date on a live run, and
  // the fixture's capture date in fixture mode — either way
  // it is known before the filer opens, so the resume
  // decision is made against it.
  const edition = fixtureMode ? (await readFixtureMeta(fixtureDir)).edition : readStartDate();

  // A filing run streams the read into persistent staging as
  // it lands (BUG-187, BUG-366), so the database check moves
  // ahead of the read: without DATABASE_URL a filing run now
  // fails before fetching instead of after it. Verify-only
  // never opens the database.
  let pool = null;
  let client = null;
  let filer = null;
  if (!verifyOnly) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool({ connectionString });
    client = await pool.connect();
    try {
      filer = await createDefencesFiler(client, edition, { progress, restart });
    } catch (error) {
      client.release();
      await pool.end();
      throw error;
    }
  }

  let processed;
  let verdict = null;
  let goldenSummary;
  // The pool holds the process open: the client is released
  // and the pool ended in the finally below, on every exit
  // — without it a finished loader hangs after its summary
  // until the runner's timeout kills it and marks it FAILED
  // (the shape the old main carried; the rework dropped it).
  try {
    try {
      const onRows = async (filedRows) => {
        if (filer) for (const row of filedRows) await filer.addRow(row);
      };
      processed = fixtureMode
        ? await readFixture(fixtureDir, { onRows, progress, resume: filer })
        : await readLive({ onRows, progress, resume: filer, edition });

      // BUG-387: the read gate — the sanity band stays inline,
      // exactly as before (the fail-closed pin expects its
      // wording here); the read-vs-expected check carries the
      // 1% tolerance after the re-fetch, and the
      // reconciliation stays exact. The tolerance is the ONLY
      // relaxation.
      if (!fixtureMode) {
        if (processed.read < BAND_LOW || processed.read > BAND_HIGH)
          throw new Error(
            `read ${processed.read} features — outside the ±10% sanity band (${BAND_LOW}–${BAND_HIGH}) around the ${SNAPSHOT} of the 6 Dec 2026 build; refusing to file`,
          );
      }
      verdict = verifyReadCounts({
        label: "flood defences",
        read: processed.read,
        expected: processed.expected,
        filed: processed.filed,
        geoless: processed.geoless,
        refetch: processed.refetch,
      });
      if (verdict.withinTolerance) {
        // LOUD, twice: the progress log line here and the run
        // summary below both carry the shortfall — a tolerated
        // short read is never silent.
        progress.warning({
          what: "read shortfall accepted (BUG-387)",
          value: verdict.notice,
          threshold: "1% after re-fetch",
        });
      }
      assertGoldenStats(processed.homeStats);
      goldenSummary = processed.homeStats
        .map((s) => {
          const miles = (s.nearest.metres / 1609.344).toFixed(3);
          return `${s.postcode.split(" ")[0]} ${formatCount(s.count)} within 2 miles (nearest ${s.nearest.subType}, ${s.nearest.watercourse}, ${miles} mi)`;
        })
        .join(" · ");
    } catch (error) {
      // BUG-248: the read, sanity band, reconciliation and
      // golden checks all fail before anything is filed.
      progress.failed({
        stage: "read",
        filed: 0,
        error,
        resume: filer ? filer.resumeNote() : "the start (nothing staged yet)",
      });
      if (filer) await filer.abort();
      throw error;
    }

    if (verifyOnly) {
      return {
        summary:
          `${ITEM} · ${SOURCE_NAME} · edition ${edition} · ${formatCount(processed.read)} features verified, nothing filed ` +
          `— golden homes OK: ${goldenSummary}` +
          (verdict?.notice ? ` · ${verdict.notice}` : ""),
      };
    }
    // BUG-265: the filing swap is the run's second long step.
    progress.stage(`filing ${formatCount(processed.read)} features — counts and swap`);
    let invalidCount;
    try {
      invalidCount = await filer.finish(processed.read);
    } catch (error) {
      // BUG-412: a disk-gate refusal is not a load failure —
      // its line is already logged; rethrow without the failed
      // line so the progress watch does not count it.
      if (isDiskGateRefusal(error)) throw error;
      progress.failed({
        stage: "filing",
        filed: 0,
        total: processed.read,
        error,
        resume: `${filer.resumeNote()} — the live layer is untouched`,
      });
      if (filer) await filer.abort();
      throw error;
    }
    return {
      summary:
        `${ITEM} · ${SOURCE_NAME} · edition ${edition} · ${formatCount(processed.read)} features filed ` +
        `(${formatCount(invalidCount)} invalid lines filed as published) — golden homes OK: ${goldenSummary}` +
        (verdict?.notice ? ` · ${verdict.notice}` : "") +
        ` · ${Math.round((Date.now() - startedAt) / 1000)}s`,
    };
  } finally {
    if (client) client.release();
    if (pool) await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (result) => {
      if (result?.summary) console.log(result.summary);
    },
    (error) => {
      // BUG-412: a gate refusal is not a failure — its own
      // line (no "FAILED") and its own exit code, so the
      // progress watch does not count it toward the resume
      // guard.
      if (isDiskGateRefusal(error)) {
        console.error(`${ITEM} disk gate refused: ${error.message}`);
        process.exitCode = DISK_GATE_REFUSAL_EXIT_CODE;
        return;
      }
      console.error(`${ITEM} FAILED: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
