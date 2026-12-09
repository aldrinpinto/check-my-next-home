// Flood defences canary probe (plan step M6.27, rewritten
// at the BUG-418 build, 6 Dec 2026).
//
// The defences loader reads the AIMS register page by page
// from the Environment Agency's OGC API Features service
// (dataset 8e5be50f-d465-11e4-ba9a-f0def148f590). What earns
// a monthly look is the SOURCE's shape, in two halves:
// the CKAN package record for
// aims-spatial-flood-defences-inc-standardised-attributes
// must still name the AfA345 product, and the OGC service
// must still list the defences collection and answer an
// items count above zero. If either moves, the loader's
// next run is at risk and the operator hears about it here
// first. (The record's GeoPackage zip is gone since
// 30 Nov 2026 — that is what raised this half of BUG-418 —
// so the probe no longer asserts it.)
//
// What this probe deliberately does NOT assert:
// - Freshness. The record's modified date is the metadata
//   record's, not the data's (measured in the prep: it read
//   2026-11-16 while the data was the 13 Nov build), so it
//   is no freshness oracle. The loader's edition stamp is
//   the read-start date, and its ±10% feature-count band is
//   the real content guard.
// - The full register. The items count is a shape check
//   (above zero), not a reconciliation — the loader's own
//   read reconciles against numberMatched.
//
// States, kept strictly separate (the planning probe's
// idiom): a source that still matches is a healthy success;
// a source whose shape moved throws (an alert — the source
// changed under the loader); a source that does not answer
// after the one retry is a skip in its own words, never read
// as healthy or as gone.
//
// Standalone module, wired into canary.mjs by one import
// and one run line, like canary-planning-application.mjs.

import { formatCount } from "./progress.mjs";
const PACKAGE_URL =
  "https://www.data.gov.uk/api/3/action/package_show?id=aims-spatial-flood-defences-inc-standardised-attributes";
const PACKAGE_NAME = "aims-spatial-flood-defences-inc-standardised-attributes";
const OGC_ROOT =
  "https://environment.data.gov.uk/geoservices/datasets/8e5be50f-d465-11e4-ba9a-f0def148f590/ogc/features/v1";
const COLLECTION = "Spatial_Flood_Defences_Including_Standardised_Attributes";
const PROBE_HEADERS = {
  Accept: "application/json",
  "User-Agent": "CheckMyNextHome/1.0 (+https://checkmynexthome.co.uk)",
};

// Mirrors canary.mjs's fetchRetry: one retry, 5xx and 429
// throw, other statuses return for the caller to read.
async function fetchRetry(url, options = {}) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, options);
      if (response.status >= 500 || response.status === 429)
        throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastError;
}

// The pure shape check over the CKAN record's result
// object. Throws with the reason on any mismatch — a moved
// shape is an alert, never a silent pass.
export function floodDefencesRecordCheck(record) {
  if (!record || typeof record !== "object")
    throw new Error(
      "the AIMS defences CKAN record is not an object — the platform's shape changed",
    );
  if (record.name !== PACKAGE_NAME)
    throw new Error(
      `the CKAN record answering for the AIMS defences package is named ${JSON.stringify(record.name)}, not ${PACKAGE_NAME} — the platform's shape changed`,
    );
  if (typeof record.notes !== "string" || !record.notes.includes("AfA345"))
    throw new Error(
      "the AIMS defences CKAN record no longer names the AfA345 product in its notes — the record's identity changed",
    );
  const resources = Array.isArray(record.resources) ? record.resources : [];
  return { resources: resources.length };
}

// The pure shape check over the OGC service's answers:
// the landing page answers with a title, the collections
// document lists the defences collection, and an items
// count is above zero. Throws with the reason on any
// mismatch — a moved shape is an alert, never a silent
// pass.
export function floodDefencesServiceCheck({ landing, collections, items }) {
  if (!landing || typeof landing !== "object" || typeof landing.title !== "string")
    throw new Error(
      "the flood defences OGC landing page does not answer with a title — the service's shape changed",
    );
  const listed = Array.isArray(collections?.collections) ? collections.collections : [];
  if (!listed.some((c) => c && c.id === COLLECTION))
    throw new Error(
      `the flood defences OGC collections document no longer lists ${COLLECTION} — the service's shape changed`,
    );
  const count = items?.numberMatched;
  if (!Number.isInteger(count) || count <= 0)
    throw new Error(
      "the flood defences OGC items count is not above zero — the service's shape changed",
    );
  return { numberMatched: count };
}

function sourceUnreachable(detail) {
  return {
    skipped:
      `source unreachable — ${detail}; the AIMS defences source's state is ` +
      `unknown this month, which is not read as healthy or as gone`,
  };
}

async function fetchJsonOrSkip(url, host) {
  let response;
  try {
    response = await fetchRetry(url, { headers: PROBE_HEADERS });
  } catch (error) {
    return { skipped: sourceUnreachable(`${host} did not answer (${error.message})`).skipped };
  }
  if (response.status === 503 || response.status === 403)
    return { skipped: sourceUnreachable(`${host} answered HTTP ${response.status}`).skipped };
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { body };
}

export function probeFloodDefences() {
  return (async () => {
    const record = await fetchJsonOrSkip(PACKAGE_URL, "www.data.gov.uk");
    if (record.skipped) return record;
    if (!record.body || typeof record.body !== "object" || record.body.success !== true)
      throw new Error(
        "the AIMS defences CKAN response is not a successful package record — the platform's shape changed",
      );
    const { resources } = floodDefencesRecordCheck(record.body.result);
    const landing = await fetchJsonOrSkip(OGC_ROOT, "the OGC service");
    if (landing.skipped) return landing;
    const collections = await fetchJsonOrSkip(`${OGC_ROOT}/collections`, "the OGC service");
    if (collections.skipped) return collections;
    const items = await fetchJsonOrSkip(
      `${OGC_ROOT}/collections/${COLLECTION}/items?limit=1&f=json`,
      "the OGC service",
    );
    if (items.skipped) return items;
    const { numberMatched } = floodDefencesServiceCheck({
      landing: landing.body,
      collections: collections.body,
      items: items.body,
    });
    return {
      logLine:
        "canary flood-defences · the AIMS record still names AfA345 " +
        `(${formatCount(resources)} resources on the record) · the OGC service lists the defences collection with ${formatCount(numberMatched)} features`,
      sourceDate: null,
      // The refresh gate (run-loaders.mjs REFRESH_GATES)
      // compares this count against the filed count.
      count: numberMatched,
    };
  })();
}
