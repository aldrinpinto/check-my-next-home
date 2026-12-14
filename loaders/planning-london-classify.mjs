// Planning London classifiers (Phase 1, 13 Dec 2026) — the
// pure record transforms for the London planning-applications
// filing, shared by the loader and its tests. No I/O, no
// database: a Datahub _source record in, a filed row's
// derived fields out. The category mapping is pinned to
// the evidence in the design doc (§3): application_type_full
// first, the reference suffix as fallback where the
// full-type is null (10% of records, 100% of telecoms).

// The borough register-search pages (R6), from the GLA's
// own "London's planning authorities" page, keyed to the
// Datahub's lpa_name spellings. This constant is the
// single source the migration seed mirrors —
// tests/planning-london-classify.test.ts pins the two to
// each other, so a link fix in one place cannot drift
// from the other.
export const BOROUGH_LINKS = {
  "Barking & Dagenham": "http://paplan.lbbd.gov.uk/online-applications/",
  Barnet: "https://publicaccess.barnet.gov.uk/online-applications/",
  Bexley: "http://pa.bexley.gov.uk/online-applications/",
  Brent:
    "https://www.brent.gov.uk/services-for-residents/planning-and-building-control/planning-and-building-control-searches/",
  Bromley: "https://searchapplications.bromley.gov.uk/onlineapplications/",
  Camden: "http://planningrecords.camden.gov.uk/Northgate/PlanningExplorer17/GeneralSearch.aspx",
  "City of London": "http://www.planning2.cityoflondon.gov.uk/online-applications/",
  Croydon: "http://publicaccess.croydon.gov.uk/online-applications/",
  Ealing: "http://www.pam.ealing.gov.uk/portal/servlets/ApplicationSearchServlet",
  Enfield: "http://planningandbuildingcontrol.enfield.gov.uk/online-applications/",
  Greenwich: "http://publicaccess.royalgreenwich.gov.uk/online-applications/",
  Hackney: "http://planning.hackney.gov.uk/Northgate/PlanningExplorer/generalsearch.aspx",
  "Hammersmith & Fulham": "http://public-access.lbhf.gov.uk/online-applications/",
  Haringey: "http://www.planningservices.haringey.gov.uk/portal/servlets/ApplicationSearchServlet",
  Harrow:
    "http://www.harrow.gov.uk/planningsearch/lg/plansearch.page?org.apache.shale.dialog.DIALOG_NAME=planningsearch&Param=lg.Planning&searchType=quick",
  Havering:
    "http://planning.havering.gov.uk/portal/page?_pageid=33,1026&_dad=portal&_schema=PORTAL",
  Hillingdon: "http://planning.hillingdon.gov.uk/OcellaWeb/planningSearch",
  Hounslow: "http://planning.hounslow.gov.uk/planning_user_accept.aspx?cookieCheck=true",
  Islington:
    "http://www.islington.gov.uk/services/planning/applications/comment/Pages/planning-search.aspx#header",
  "Kensington & Chelsea":
    "https://www.rbkc.gov.uk/planning/searches/default.aspx?adv=1#advancedSearch",
  Kingston: "http://www6.kingston.gov.uk/propertyServices/planning/Search",
  Lambeth: "http://planning.lambeth.gov.uk/online-applications/",
  Lewisham: "http://planning.lewisham.gov.uk/online-applications/",
  Merton: "http://planning.merton.gov.uk/Northgate/PlanningExplorerAA/GeneralSearch.aspx",
  Newham:
    "https://pa.newham.gov.uk/online-applications/search.do?action=simple&searchType=Application",
  Redbridge: "http://planning.redbridge.gov.uk/swiftlg/apas/run/wphappcriteria.display",
  Richmond: "http://www2.richmond.gov.uk/PlanData2/Planning_Search.aspx",
  Southwark: "http://planbuild.southwark.gov.uk:8190/online-applications/",
  Sutton: "http://gis.sutton.gov.uk/FASTWEB/welcome.asp",
  "Tower Hamlets": "https://development.towerhamlets.gov.uk/online-applications/",
  "Waltham Forest":
    "http://planning.walthamforest.gov.uk/Planning/lg/plansearch.page?org.apache.shale.dialog.DIALOG_NAME=gfplanningsearch&Param=APP.Planning",
  Wandsworth: "https://planning1.wandsworth.gov.uk/Northgate/PlanningExplorer/GeneralSearch.aspx",
  Westminster: "http://idoxpa.westminster.gov.uk/online-applications/",
};

// The fallback for a borough the links table does not
// know: the GLA's own planning-authorities page, never a
// null link.
export const GLA_AUTHORITIES_URL =
  "https://www.london.gov.uk/programmes-strategies/londons-planning-authorities";

// The reference suffix of a Datahub record — the last
// segment of lpa_app_no ("26/00435/PREHH" -> "PREHH").
// Numeric-only "suffixes" ("24/00123" -> "00123") are the
// year, not a type, and classify as unknown.
export function referenceSuffix(reference) {
  if (typeof reference !== "string") return null;
  const last = reference.split("/").pop() ?? "";
  return last.trim().toUpperCase() || null;
}

// Suffixes the loader drops outright, counted + logged.
// PREHH is NOT here: the approved prep (R1) omitted it
// as supposed pre-application advice, but three
// independent sources proved it a genuine prior approval
// ("Prior Approval: Larger Home Extension"), and the
// founder ruled 13 Dec 2026 to INCLUDE it as a proposal
// — the golden headline is 46, not 41. The omission
// lives on as this one constant, so the ruling can be
// reversed in one line.
export const EXCLUDED_SUFFIXES = [];

// Licences are not planning applications (17 records,
// all Barnet, all null full-type) — dropped at load,
// counted + logged.
export const LICENCE_SUFFIX = "LIC";

// Appeals are excluded per D14/R3 (the refused proposal
// stays listed; the appeal itself never does). The
// capitalisation variant is real — all three spellings
// were seen in the samples.
const APPEAL_STATUSES = new Set(["APPEAL IN PROGRESS", "APPEAL RECEIVED", "APPEAL IN PROGRESS"]);

const EXISTING_USE_SUFFIXES = new Set(["CLE", "CLUE", "CEU", "191"]);
const S106_SUFFIX = "S106";

// Full-type pins (design §3.4). The discharge wording
// comes in two variants ("Approval of details reserved
// by a condition (discharge)" and "Approval of details
// (discharge)"), so the discharge rule matches the word
// itself — no other full-type in 9,200 sampled records
// carries it.
const CONDITIONS_FULL_TYPES = new Set(["Removal/Variation of a condition"]);
const AMENDMENTS_FULL_TYPES = new Set(["Non-Material Amendment", "S73 Minor Material Amendment"]);
const TREES_FULL_TYPES = new Set(["Tree works: Trees in conservation areas/subject to TPOs"]);
const TELECOMS_FULL_TYPES = new Set([
  "Prior Approval: Development for electronic communications network",
]);
const EXISTING_USE_FULL_TYPES = new Set(["Lawful development: Existing use"]);

// Suffix fallbacks where the full-type is null
// (design §3.4). S73's known-type distribution is 51
// Removal/Variation vs 1 Non-Material, so a null-type
// S73 goes to Conditions.
const CONDITIONS_SUFFIXES = new Set(["AOD", "CON", "S73"]);
const AMENDMENTS_SUFFIXES = new Set(["NONMAT", "NMA"]);
const TREES_SUFFIXES = new Set(["TPO"]);
const TELECOMS_SUFFIXES = new Set(["TEL", "PNT", "PRICOM"]);

// Classify one Datahub _source record. Returns the filed
// category, or null with a drop reason. Unclassifiable
// records (null full-type AND no known suffix — ~3% of
// the slice, mostly year/number references) default to
// proposal, flagged, so the loader can log them —
// defaulting to proposal never hides a real application.
export function classifyRecord(source) {
  const suffix = referenceSuffix(source.lpa_app_no);
  const fullType =
    typeof source.application_type_full === "string" ? source.application_type_full.trim() : null;
  const status = typeof source.status === "string" ? source.status.trim().toUpperCase() : "";

  if (suffix === LICENCE_SUFFIX) return { category: null, dropReason: "licence" };
  if (APPEAL_STATUSES.has(status)) return { category: null, dropReason: "appeal" };
  if (suffix !== null && EXCLUDED_SUFFIXES.includes(suffix))
    return { category: null, dropReason: "excluded-suffix" };

  if (suffix === S106_SUFFIX) return { category: "s106", dropReason: null };
  if (
    (suffix !== null && EXISTING_USE_SUFFIXES.has(suffix)) ||
    (fullType !== null && EXISTING_USE_FULL_TYPES.has(fullType))
  )
    return { category: "existing_use", dropReason: null };

  if (
    (fullType !== null && CONDITIONS_FULL_TYPES.has(fullType)) ||
    (fullType !== null && fullType.toLowerCase().includes("discharge")) ||
    (fullType === null && suffix !== null && CONDITIONS_SUFFIXES.has(suffix))
  )
    return { category: "conditions", dropReason: null };
  if (
    (fullType !== null && AMENDMENTS_FULL_TYPES.has(fullType)) ||
    (fullType === null && suffix !== null && AMENDMENTS_SUFFIXES.has(suffix))
  )
    return { category: "amendments", dropReason: null };
  if (
    (fullType !== null && TREES_FULL_TYPES.has(fullType)) ||
    (fullType === null && suffix !== null && TREES_SUFFIXES.has(suffix))
  )
    return { category: "trees", dropReason: null };
  if (
    (fullType !== null && TELECOMS_FULL_TYPES.has(fullType)) ||
    (fullType === null && suffix !== null && TELECOMS_SUFFIXES.has(suffix))
  )
    return { category: "telecoms", dropReason: null };

  // Everything else substantive is a proposal — full
  // permission, householder, outline, reserved matters,
  // listed building consent, lawful proposed use (CLP),
  // every prior approval (PNH / PRIEXT larger home
  // extension, change of use, demolition, additional
  // storeys), advertisement consent (the open edge —
  // a genuine planning decision, listed as a proposal
  // until the founder says otherwise), and the
  // unclassifiable remainder, flagged.
  const unclassifiable = fullType === null && (suffix === null || /^\d+$/.test(suffix));
  return { category: "proposal", dropReason: null, unclassifiable: unclassifiable || undefined };
}

// Decision normalisation (R7, design §4): the decision
// field if present, else status, else "Awaiting
// decision". Unmapped values are rendered with the raw
// value and flagged, never silently dropped — the load
// report lists every unmapped value and its count so
// the map can be extended on the next refresh.
const DECISION_MAP = {
  APPROVED: "Approved",
  APPROVE: "Approved",
  REFUSED: "Refused",
  REF: "Refused",
  WITHDRAWN: "Withdrawn",
  WDN: "Withdrawn",
  "NOT REQUIRED": "Not required",
  "NO OBJECTION TO PROPOSAL (OBS ONLY)": "No objection",
  "SPLIT DECISION": "Split decision",
  DISMISSED: "Dismissed",
  ALLOWED: "Allowed",
  COMPLETED: "Completed",
  COMMENCED: "Commenced",
  SUPERSEDED: "Superseded",
  LAPSED: "Lapsed",
  CLOSED: "Closed",
  "APPLICATION UNDER CONSIDERATION": "Under consideration",
  "APPLICATION RECEIVED": "Application received",
  "APPLICATION INVALID": "Application invalid",
  UNKNOWN: "Status not recorded",
  HISTORICAL: "Historical",
  "COMMENT ISSUED": "Comment issued",
  "OPINION ISSUED": "Opinion issued",
  "CALLED IN BY SECRETARY OF STATE": "Called in by the Secretary of State",
  "DECLINED TO DETERMINE": "Declined to determine",
};

export function normaliseDecision(decision, status) {
  const raw = [decision, status].find((v) => typeof v === "string" && v.trim() !== "");
  if (raw === undefined) return { norm: "Awaiting decision", raw: null, unmapped: false };
  const norm = DECISION_MAP[raw.trim().toUpperCase()];
  if (norm) return { norm, raw: raw.trim(), unmapped: false };
  return { norm: raw.trim(), raw: raw.trim(), unmapped: true };
}

// UPRN normalisation (design §7): strip non-digits,
// left-pad to 12 — the Datahub carries padded strings
// ("000046007808"), bare numbers ("46068169") and
// absent; the EPC side carries bare numbers.
export function normaliseUprn(uprn) {
  if (uprn === null || uprn === undefined) return null;
  const digits = String(uprn).replace(/\D/g, "");
  if (digits === "") return null;
  return digits.padStart(12, "0");
}

// The Datahub's dates are DD/MM/YYYY. Returns ISO
// (YYYY-MM-DD) or null where the value is absent or
// unparseable — never a guessed date.
export function parseDatahubDate(value) {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const [, d, mo, y] = m;
  const iso = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (
    Number.isNaN(check.getTime()) ||
    check.getUTCFullYear() !== Number(y) ||
    check.getUTCMonth() + 1 !== Number(mo) ||
    check.getUTCDate() !== Number(d)
  )
    return null;
  return iso;
}

// The junk centroid (design §5): exactly one point —
// sea off Cornwall — carrying 10.6% of the slice.
// Filed anyway (R8), flagged, so counts can report it.
export const JUNK_CENTROID = { lat: 49.766807, lon: -7.55716 };

export function isJunkCentroid(lat, lon) {
  if (typeof lat !== "number" || typeof lon !== "number") return false;
  return Math.abs(lat - JUNK_CENTROID.lat) < 1e-6 && Math.abs(lon - JUNK_CENTROID.lon) < 1e-6;
}

// The site key (R4 grouping): the UPRN where present,
// else the normalised street + site number + postcode.
export function siteKeyFor(uprn, street, siteNumber, postcode) {
  if (uprn) return uprn;
  const norm = (v) =>
    (v ?? "")
      .toString()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  return [norm(street), norm(siteNumber), norm(postcode)].filter(Boolean).join(" | ");
}

// The 3-year window's start, as the range query wants
// it (DD/MM/YYYY, format dd/MM/yyyy — verified working).
export function windowStartDdMmYyyy(today = new Date()) {
  const start = new Date(
    Date.UTC(today.getUTCFullYear() - 3, today.getUTCMonth(), today.getUTCDate()),
  );
  const d = String(start.getUTCDate()).padStart(2, "0");
  const m = String(start.getUTCMonth() + 1).padStart(2, "0");
  return `${d}/${m}/${start.getUTCFullYear()}`;
}

// The source URL only where the Datahub value is a real
// http(s) link — 6 records carry a page title instead.
export function sourceUrlOrNull(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}
