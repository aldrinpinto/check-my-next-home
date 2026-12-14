import { displayText, type AddressResolution } from "./address";
import type {
  AreaBundle,
  AreaSections,
  CensusRowServed,
  CensusSection,
  CensusTableServed,
  CompanyTitleServed,
  PlanningApplicationsSection,
  PlanningLondonRow,
  ServedCertificate,
} from "./area-bundle";
import { PLANNING_LONDON_RADIUS_MILES } from "./area-bundle";
import {
  MORTGAGE_DEFAULT_DEPOSIT_PCT,
  MORTGAGE_DEFAULT_RATE_PCT,
  MORTGAGE_DEFAULT_TERM_YEARS,
  SCOTLAND_TAX_LINE,
  SCOTLAND_TAX_LINK,
  STAMP_DUTY_RATES_LINE,
  STAMP_DUTY_RATES_URL,
  WALES_TAX_LINE_REPORT,
  WALES_TAX_LINK,
  defaultDeposit,
  mortgageMonthly,
  stampDuty,
} from "./calculators";
import { CHECK_PAGES } from "./check-pages";
import type { CrimeBundle, ServedCrime } from "./crime";
import { CRIME_CATEGORY_SLUGS, crimeCategoryLabel } from "./district";
import {
  FLOOD_BAND_DEFINITIONS,
  FLOOD_ZONE_1_DEFINITION,
  type FloodBundle,
  type FloodLiveWarnings,
  type FloodMapPolygonSet,
  type FloodMaps,
  type ServedFloodDefence,
  type ServedFloodLayer,
  type ServedFloodWarning,
} from "./flood";
import { formatFiledDate, formatMiles, formatPounds, nationOfLsoa } from "./journey";
import { RADIUS_MILES, SELECTIVE_LIST_SIZE, SELECTIVE_SEARCH_MILES } from "./nearby";
import type { CategoryAnswer, NearbyBundle, NearbyCategory, NearbyPlace } from "./nearby";
import { nationOfPostcode } from "./nation";
import {
  CATCHMENT_LINK,
  POLYGON_FEATURE_NAMES,
  distanceBand,
  groupPlanningConstraints,
  polygonFact,
  reportRoute,
  titleCaseName,
  worshipDetailDisplay,
  type DistanceBand,
  type DistanceFamily,
  type PlanningConstraintInput,
} from "./results";
import { REPORT_DOOR_STATE, type ReportDoorState } from "./site";
import type { ServedSale, SoldPricesBundle } from "./sold-prices";

// The on-screen report (plan step M8.1): the detailed
// report's ten sections, built from the five check
// bundles exactly as the serve layer assembles them for
// the free check — wired to the real backend from the
// first step (D67), no mock data path anywhere.
//
// THE SNAPSHOT DECISION (M8.1 scope note (iv), settled
// here for M8.4 to consume): there is ONE snapshot source
// for a report — this module's buildReportView. It takes
// the five served bundles plus the resolution and returns
// a plain, JSON-serialisable view model (ReportView):
// every figure, line and ordering the report shows is
// decided here, once. The on-screen renderer
// (components/ReportPage.tsx) renders that model and
// derives nothing; the PDF renderer at M8.4 consumes the
// SAME model and derives nothing either, so the screen
// and the PDF can never disagree about what a report
// says. The database `reports` table is the M9-era
// order/delivery record, not a content store — nothing
// here reads or writes it.
//
// THE BUYER-ROUTE SEAM (M8.1 scope note (ii)): a bought
// report is reached at REPORT_VIEW_ROUTE ("/report/view")
// with the journey family's own parameters — ?postcode=
// and, for a single home, &home= (the homeKeyOf key, as
// reportRoute builds for the door) — and, since BUG-324,
// &token= carrying the delivery email's signed download
// token, which the gate reads before serving. M8.6's safe
// download links, M8.7's tester unlock and M9's payment
// wiring all land on this route and these parameters;
// nothing later needs a second shape. While
// REPORT_DOOR_STATE holds, the route serves nobody: app/
// report/view/page.tsx redirects to the door
// (reportRoute) before any bundle is assembled, so the
// complete pages exist behind the door and the door is
// not weakened (scope note (i)). Since BUG-324 the
// route serves nobody without a verified token either —
// a paid door state alone no longer opens it.
// The flip is the reviewed constant's own change at
// M8.7/M9.6, in the same commit as the lines it gates
// (the M7.6 pattern).
//
// Format authorities: the approved report format (the
// Birkdale detailed-report artifact, v12) governs section
// order, content and wording; the Final Sample Master's
// view 7, minus its SAMPLE furniture, governs the
// on-screen layout. Where the samples and the decisions
// disagree, the decisions govern (the M8.1 carve-outs:
// no IMD rank or score anywhere — the decile in words
// only; no monthly cost-of-ownership figure anywhere;
// the flood section in its served three-layer form;
// crime with its D39 calibration lines). Nation rendering
// inherits the bundles' own not-covered states section
// by section (scope note (v)): a Scottish or Northern
// Irish report renders each section's named not-covered
// state, never a blank and never England data.
//
// THE COMPOSITION LAYER (M8.4 PDF parity audit, 21 Nov
// 2026 — BUG-039/040/041/042/049/058/065): the report
// composes its own sentences here, from the bundles'
// served figures and facts — it does not lift the
// brains' raw lines as standalone text. The brains' line
// texts are composed for their labelled contexts on the
// results page (continuation fragments, lowercase starts,
// subject carried by the heading); lifted raw into the
// report they read as fragments, drop their subjects,
// and in the median's case never state the figure at
// all. So: the short version's bullets, Section 4's
// crime bullets, Section 6's census intro and Section
// 10's sources are composed in this module, with their
// key facts in bold segments; standalone brain lines
// that remain are sentence-cased at the point they are
// placed; and explanation-grade text rides in note
// blocks, never inside findings at body size (BUG-050).
// The brains and the results page are untouched by all
// of this. (BUG-045 likewise restores Section 1's
// sample form — four tiles and the five-column history
// table — over the M8.1 two-tile carve-out: the added
// cells are arithmetic over the home's own consecutive
// filed sales only; see section1.)

export const REPORT_VIEW_ROUTE = "/report/view";

// The buyer-route seam's address builder, on reportRoute's
// own pattern: the postcode always, the home key where the
// report is for one home, and — since BUG-324 — the view
// token where the caller holds one (the delivery email's
// signed download token, minted by
// lib/server/report-view-access.ts): the token rides as
// &token=, and the view route's gate reads it.
export function reportViewRoute(
  postcode: string,
  homeKey?: string | null,
  token?: string | null,
): string {
  const params = new URLSearchParams({ postcode });
  if (homeKey) params.set("home", homeKey);
  if (token) params.set("token", token);
  return `${REPORT_VIEW_ROUTE}?${params.toString()}`;
}

// The door gate for the view route, factored out of the
// page so the seam is testable without a server: while
// the door state is "holding" the answer is the door's
// own href for the same identity; in any later state the
// answer is still the door UNLESS the reader's access
// has been verified — the BUG-324 fix. A verified reader
// is one holding the delivery email's signed token for
// a fulfilled order for this home, as
// lib/server/report-view-access.ts proves it; the page
// does the proving and passes the answer in. The gate
// itself stays pure: it decides from the door state and
// the verified flag, and never reads a token or a claim.
export function reportViewGate(
  postcode: string,
  homeKey: string | null,
  doorState: ReportDoorState = REPORT_DOOR_STATE,
  accessVerified = false,
): { action: "door"; href: string } | { action: "serve" } {
  if (doorState === "holding") return { action: "door", href: reportRoute(postcode, homeKey) };
  if (!accessVerified) return { action: "door", href: reportRoute(postcode, homeKey) };
  return { action: "serve" };
}

// The full D9 standing wording, verbatim (decision D9:
// "use it verbatim or near-verbatim wherever a disclaimer
// block appears" — every report, on-screen and PDF,
// carries it in the closing disclaimer block). The short
// form beside the free results is DISCLAIMER_SHORT_FORM
// in lib/site.ts; this is the report's full form, pinned
// by tests/report.test.ts.
export const REPORT_DISCLAIMER_D9 =
  "We present official data as it is published, with its source and date. We do not score, rate or recommend homes or areas, and we do not interpret the data for you — what it means for your decision is your own judgement. Data can be wrong at source, out of date, or incomplete; before you rely on any figure, check it with the council, your solicitor, or the body that published it.";

// The check explanations named in the report (the M7.12
// deferral, discharged at this step): each report section
// names its own How-we-check page(s) — the /check/ pages
// whose method the section's figures rest on — rendered
// as the closing section's one link list (Section 10; the
// per-section link rows the M8.1 build appended were
// removed by the parity audit, BUG-052 — the sample
// carries check links only in its Sources section).
// Paths are keys of CHECK_PAGES; labels come from there,
// never re-typed. The union of this map's values IS the
// app's check-page set — a test pins the equality (the
// print-check batch, item 21): the report may never link
// to a page that does not exist, nor leave a check page
// unlinked. Section 6 (the neighbourhood) names no page
// since the follow-up stack: its two explained blocks
// moved out — planning applications to Section 7 and
// clean air zones to Section 4 (BUG-125 / BUG-118) —
// and the Census and benefits blocks carry no check page
// and keep their bases in the report itself (item 20).
// Section 7 also names the building-safety page: the
// block's long explainer lives there now, the report
// keeping one small-print line (BUG-128).
// Section 1 also names the council-tax and flood-risk
// pages (M8.9): its Material Information checklist states
// the Band D average and the home's flood standing, whose
// method those two pages carry. The company-ownership
// block carries no check page — like Census and benefits,
// its explanation (the brain's own explainer, with the
// No's three caveats) stays in the report itself.
export const REPORT_SECTION_CHECK_LINKS: Record<number, string[]> = {
  1: ["/check/sold-prices", "/check/epc", "/check/council-tax-band", "/check/flood-risk"],
  2: ["/check/sold-prices"],
  3: ["/check/schools"],
  4: ["/check/family-essentials", "/check/air-quality", "/check/noise", "/check/crime"],
  5: ["/check/everyday-life", "/check/family-essentials", "/check/public-transport"],
  6: ["/check/neighbours"],
  7: [
    "/check/council-tax-band",
    "/check/epc",
    "/check/solar-potential",
    "/check/ev-charging",
    "/check/broadband",
    "/check/mobile-coverage",
    "/check/planning-constraints",
    "/check/building-safety",
  ],
  8: ["/check/flood-risk"],
  9: [],
  10: [],
};

// ------------------------------------------------------------------
// The view model — plain data, JSON-serialisable, the one
// snapshot source (see the header). The renderers (screen
// now, PDF at M8.4) map blocks to their medium and derive
// nothing.
// ------------------------------------------------------------------

// One run of text inside a composed line: the report's
// own composition marks its key facts (figures, distances,
// names) bold, in the sample report's form (the M8.4 PDF
// parity audit, BUG-039: the short version's model carried
// plain strings, so no bullet could carry a bold fact at
// all). A rich line is a list of these segments; the
// renderer maps bold to <strong> and derives nothing.
export interface ReportRichSegment {
  text: string;
  bold?: boolean;
  // A link run (the Sources section's named records): the
  // renderer prints it as a link on screen and, in the
  // PDF's closing section, with its URL beside it.
  href?: string;
}

export type ReportRichLine = ReportRichSegment[];

export interface ReportRow {
  name: string;
  detail: string | null;
  tag: string | null;
  // The tag prints in its highlighted form (the sample's
  // brass-pale pill) rather than the plain pill — the
  // "Grammar school" label (print-check item 7).
  tagStar?: boolean;
  dist: string | null;
  // The distance chip's colour band, from the results
  // page's own distanceBand rules for the row's family
  // (print-check item 8 — no new thresholds are invented
  // here; the band is computed where the row is built).
  distBand?: DistanceBand;
  // Lines that belong to this row alone, printed under it
  // (a school's destinations block, a surgery's CQC
  // rating line).
  extra: string[];
  // The row's own link (the London planning rows'
  // borough register link): the renderer prints it under
  // the row as a link, opening in a new tab like every
  // lineLink. Absent where the row carries no link.
  link?: { label: string; href: string };
  // The row's facts as a bullet list under it (BUG-070:
  // a school's destinations and sixth-form facts print
  // as bullets, not as a stack of look-alike lines).
  bullets?: string[];
  // The row's explanation-grade lines, printed under it
  // in the small-print treatment (BUG-068/086: the
  // "Sustained means…" line and its kin).
  notes?: string[];
}

export interface ReportMapPin {
  n: number;
  name: string;
  group: string;
  miles: number;
  // The legend's distance, formatted as the rest of the
  // report formats distances (formatMiles — "0.3", never
  // the raw filed figure; print-check item 19).
  milesLabel: string;
  x: number;
  y: number;
}

export interface ReportMapModel {
  // The projection is decided here, in the model: mile
  // offsets from the home, fitted to the renderer's
  // viewBox (760 × 520) at one uniform scale, so the PDF
  // draws the identical picture from the same numbers.
  homeX: number;
  homeY: number;
  homeLabel: string;
  rings: { r: number; label: string }[];
  // The filed street lines as the picture's ground, drawn
  // under the pins (print-check item 19): the same street
  // lines the flood pictures draw, projected into this
  // map's mile space. Absent where no street lines are
  // held for the frame — the rings-only diagram stands.
  streets?: { d: string; home: boolean }[];
  pins: ReportMapPin[];
  caption: string;
  ariaLabel: string;
}

// The dot-plot model (M8.2): every coordinate decided
// here, on the Section 5 map pattern — the renderer maps
// the numbers to SVG and derives nothing, so M8.4's PDF
// draws the identical picture. The plot carries one dot
// per counted sale (the full counted set the median is
// drawn from — no chart-only cap, founder ruling
// 20 Nov 2026), the median as a dashed line, and, at
// rung 1, the home's own last sale as the brass dot.
export interface ReportDotPlotModel {
  title: string;
  // The viewBox is 760 wide; its height grows in fixed
  // 14px steps as same-price stacks rise (the Master's
  // form at two stack rows is 760 × 118).
  height: number;
  axisY: number;
  tickY: number;
  // The median stated as a text line under the card's
  // title, above the plot (BUG-104): the figure, its
  // counted set, and what a median is — the in-plot
  // label the first pass overprinted is gone.
  medianLine: string;
  median: {
    x: number;
    lineY1: number;
    lineY2: number;
  };
  dots: { x: number; y: number }[];
  home: {
    x: number;
    y: number;
    label: string;
    anchor: "start" | "middle" | "end";
    labelY: number;
  } | null;
  ticks: { x: number; label: string; anchor: "start" | "middle" | "end" }[];
  caption: string;
  ariaLabel: string;
}

// The month-chart model (M8.2): the twelve monthly counts
// as vertical bars on a nice-step axis (1/2/5 × 10^n,
// founder ruling 20 Nov 2026), values printed on every
// bar, geometry decided here like the dot plot's.
export interface ReportMonthChartModel {
  title: string;
  height: number;
  gridlines: { y: number; label: string; baseline: boolean }[];
  bars: {
    x: number;
    y: number;
    height: number;
    cx: number;
    value: string;
    valueY: number;
    month: string;
  }[];
  caption: string;
  ariaLabel: string;
}

// The flood-map model (M8.3): one of Section 8's two map
// pictures, drawn from the flood bundle's own filed
// geometry (lib/flood.ts's maps sibling) over the street
// lines we hold. Every coordinate is decided here, on the
// Section 5 map pattern: the frame the bundle clipped to
// (a mile in each direction, the postcode point centred)
// projects in mile space at ONE uniform scale onto the
// 760 × 560 viewBox — fitted to the height, centred on
// the pin — so distances on the picture are true in
// every direction and M8.4's PDF draws the identical
// picture from the same numbers. The drawn
// geometry rides in the model twice over — as SVG path
// strings for the renderer and as projected point arrays
// — because the M8.3 promise assertions run against the
// DRAWN geometry: the point arrays are what the picture
// actually shades. Flood defences are never drawn (the
// founder's ruling: they are a list, not a picture), and
// a picture exists only where its layer's shapes are
// filed for the frame (see buildFloodMapModels).
export interface ReportFloodMapModel {
  title: string;
  width: 760;
  height: 560;
  homeX: 380;
  homeY: 280;
  // The drawn street lines: path data, and whether
  // this line is the home's own street (drawn in the
  // strong tint and named in the caption's clear
  // case). BUG-170: the model carries the path data
  // only — the projected points the path was built
  // from rode along until this fix and doubled the
  // geometry every view serialised; nothing downstream
  // reads them (the renderer draws the path, the PDF
  // draws the path), so they stay behind in the
  // builder as locals.
  streets: { d: string; home: boolean; name: string | null }[];
  // The home street's name, labelled on the picture along
  // its own line near the pin (the founder's ruling of
  // 20 Nov 2026, on the independent audit's Divergence 2:
  // the sample's hand-made pictures name their streets;
  // the product names the home street only). Anchor point
  // and rotation are decided here; null where the home
  // street is not resolved or not drawn.
  homeStreetLabel: { text: string; x: number; y: number; angle: number } | null;
  // The shaded shapes, weakest first (draw order): each
  // carries its filed label, its display label, its fill
  // and its path data. BUG-170: the projected polygons
  // the path was built from no longer ride along (they
  // doubled the geometry, like the streets' points);
  // the count of areas survives as a number, which is
  // all the aria summary ever read from them.
  shades: {
    label: string;
    displayLabel: string;
    fill: string;
    d: string;
    areas: number;
  }[];
  legend: { label: string; fill: string }[];
  caption: string;
  attribution: string;
  ariaLabel: string;
}

// The attribution line every flood-map picture carries
// (the ODbL's condition, and the EA shapes' licence).
export const FLOOD_MAP_ATTRIBUTION =
  "Street data © OpenStreetMap contributors, available under the Open Database Licence. Flood shapes: Environment Agency, licensed under the Open Government Licence.";

// The flood shading language: one water family, deep for
// the serious end of each product, pale for the lighter —
// Flood Zone 3 against Flood Zone 2 on the planning
// picture; High, Medium, Low on the surface-water one.
const FLOOD_ZONE_FILLS: Record<string, string> = { FZ3: "#4E7FA8", FZ2: "#A9C6DE" };
const ROFSW_FILLS: Record<string, string> = { High: "#4E7FA8", Medium: "#86AECD", Low: "#C3D8EA" };

export type ReportBlock =
  | { type: "intro"; text: string }
  | { type: "line"; text: string }
  // A "none found" finding: the format prints these in
  // bold only (the approved format's rule).
  | { type: "boldLine"; text: string }
  | { type: "sub"; text: string }
  // A layer-3 group heading (BUG-119/BUG-121): semibold
  // sentence case, no rule — for groups inside a layer-2
  // block (numbered improvement steps, the EV halves).
  | { type: "sub3"; text: string }
  // A tile's value normally prints at the tile size; a
  // long value (the span-of-sales years) prints at the
  // sample's reduced size instead (BUG-054).
  | { type: "tiles"; tiles: { label: string; value: string; sub: string; smallValue?: boolean }[] }
  | { type: "rows"; rows: ReportRow[] }
  // boldColumns: the column indexes whose cells print
  // bold (Section 1's sale-price column, in the sample's
  // form). cellTones / cellSubs: a per-cell colour tone
  // (the air and noise tables' yardstick cells — the air
  // table's UK-limit-only bands, green under half the
  // limit, orange at half or more within it, red over
  // it; the noise table's bands, green the lowest
  // published band, red entirely at or above its WHO
  // guideline, no orange (BUG-399 ruling change, 28 Nov
  // 2026); BUG-073 / BUG-076,
  // succeeding print-check item 2's red-only alert) and a per-cell
  // second line (the figure's position against its
  // yardsticks, printed inside the table with its
  // figure). Both are sparse grids aligned with rows;
  // an absent entry is a plain cell. align: the
  // deliberate per-column alignment (BUG-088) — text
  // left, figures right, long-form text never
  // right-aligned; absent, the renderer's standing
  // default (first column left, the rest right) stands.
  | {
      type: "table";
      head: string[];
      rows: string[][];
      caption?: string;
      boldColumns?: number[];
      cellTones?: ("green" | "orange" | "red" | null)[][];
      cellSubs?: (string | null)[][];
      align?: ("left" | "right")[];
    }
  // A bar chart in a chart card (M8.2's form of the M8.1
  // block): the view decides each row's bar width, its
  // printed value and its fill strength — the largest row
  // full-strength, the rest the pale tint (the sample
  // kit's rule). The renderer maps and decides nothing.
  | {
      type: "bars";
      title: string;
      rows: { label: string; widthPct: number; value: string; strong: boolean }[];
      caption: string;
    }
  // A stat-tile chart card (the Census Age card): a chart
  // card whose body is one stat tile, not bars.
  | {
      type: "statTile";
      title: string;
      label: string;
      value: string;
      sub: string | null;
      caption: string;
    }
  // Chart cards arranged two-abreast (the Census grid).
  | { type: "chartGrid"; cards: ReportBlock[] }
  | { type: "dotPlot"; plot: ReportDotPlotModel }
  | { type: "monthChart"; chart: ReportMonthChartModel }
  | { type: "list"; items: string[] }
  // A tight bullet list of composed lines (the short
  // version's groups are built from these too): each item
  // is a rich line, so its key facts can print bold.
  | { type: "richList"; items: ReportRichLine[] }
  // The seller questions (M8.5): Section 9's numbered
  // list — each item a hand-written block's title and
  // text, selected by fixed rules from the report's own
  // facts (see section9). The renderer prints the
  // ordered list in the sample's form (ol.rpt-seller),
  // so an item's position IS its question number — the
  // flood block's "Question 1" standing (the Exeter
  // sample's cross-reference) reads it.
  | { type: "questions"; items: { title: string; text: string }[] }
  | { type: "note"; text: string }
  | { type: "lineLink"; text: string; label: string; href: string }
  // A link standing in the small-print dress (the note
  // style's size), where the line it belongs to is
  // furniture rather than a finding — the mortgage
  // block's official rates link (BUG-137). Rendered in
  // the note's classes with the anchor inside; like
  // lineLink, its label is a composed constant and the
  // capitalisation/sentence passes leave it untouched.
  | { type: "noteLink"; text: string; label: string; href: string }
  | { type: "map"; map: ReportMapModel }
  | { type: "floodMap"; map: ReportFloodMapModel }
  // The EPC band chart (BUG-158): the rating scale as
  // the sample report draws it — one bar per band in the
  // scale's own colours, widths stepping down, the
  // home's band outlined and labelled "X — this home,
  // N", each bar's score range at its right. Composed
  // whole here (the renderer maps and decides nothing,
  // as with the bars block): the bars drawn, their
  // colours, widths and labels all stand in this model.
  | {
      type: "epc-chart";
      ariaLabel: string;
      bars: {
        band: string;
        label: string;
        range: string;
        colour: string;
        widthPct: number;
        darkText: boolean;
        here: boolean;
      }[];
    }
  | { type: "links"; links: { label: string; href: string }[] };

export interface ReportSectionView {
  number: number;
  title: string;
  blocks: ReportBlock[];
}

export interface ReportView {
  masthead: {
    brandLine: string;
    title: string;
    addressLine: string | null;
    meta: { label: string; value: string }[];
    preparedLine: string;
  };
  // The short version's bullets are composed lines, not
  // lifted brain text: standalone sentences with their
  // key facts in bold segments (BUG-039/040).
  shortVersion: { groups: { heading: string; lines: ReportRichLine[] }[] } | null;
  sections: ReportSectionView[];
}

export interface ReportInput {
  resolution: AddressResolution;
  nearby: NearbyBundle;
  flood: FloodBundle;
  area: AreaBundle;
  sold: SoldPricesBundle;
  crime: CrimeBundle;
  now: Date;
}

// ------------------------------------------------------------------
// Small shared forms
// ------------------------------------------------------------------

// The sold-prices register codes in their display words —
// the same maps lib/results.ts and lib/shortlist-card.ts
// carry (theirs are module-private); keep the three in
// step.
const PROPERTY_TYPE_LABELS: Record<string, string> = {
  D: "Detached",
  S: "Semi-detached",
  T: "Terraced",
  F: "Flat or maisonette",
  O: "Other",
};
const TENURE_LABELS: Record<string, string> = {
  F: "Freehold",
  L: "Leasehold",
};

function monthLabel(isoMonth: string): string {
  const match = /^(\d{4})-(\d{2})/.exec(isoMonth);
  if (!match) return isoMonth;
  const months = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  return `${months[Number(match[2]) - 1] ?? isoMonth} ${match[1]}`;
}

function monthName(isoMonth: string): string {
  const label = monthLabel(isoMonth);
  const space = label.lastIndexOf(" ");
  return space > 0 ? label.slice(0, space) : label;
}

function monthYear(isoMonth: string): string {
  const label = monthLabel(isoMonth);
  const space = label.lastIndexOf(" ");
  return space > 0 ? label.slice(space + 1) : "";
}

const MONTH_ABBREVIATIONS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

// "2022-03-22" → "22 Mar 2022": the sample report's date
// form for the masthead strip and the tile subs (the
// masthead's Report date and the prose dates keep
// formatFiledDate's full month). An unparseable value is
// served raw, on formatFiledDate's own rule.
function formatShortFiledDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return iso;
  const month = MONTH_ABBREVIATIONS[Number(match[2]) - 1];
  if (!month) return iso;
  return `${Number(match[3])} ${month} ${match[1]}`;
}

// A brain line standing alone in the report reads as a
// sentence: its first letter capitalised (BUG-065 — the
// brains compose continuation fragments for their labelled
// contexts on the results page, lowercase starts and all;
// the report's standalone lines may not inherit the
// fragment form). Only the first letter changes — the
// line's own words are untouched.
function sentence(text: string): string {
  return text.length > 0 ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

// A sentence with its full stop assured: brain fragments
// carry none (they sit under labels elsewhere), and a
// standalone bullet may not end mid-air.
function sentenceLine(text: string): string {
  const composed = sentence(text);
  return /[.!?]$/.test(composed) ? composed : `${composed}.`;
}

// Segment shorthands for the composed lines.
function seg(text: string): ReportRichSegment {
  return { text };
}
function boldSeg(text: string): ReportRichSegment {
  return { text, bold: true };
}

// ------------------------------------------------------------------
// Chart machinery (M8.2) — the scale rules, settled here
// and pinned by tests/report.test.ts. Every chart's
// geometry is decided in this module; the renderers map
// the models to SVG/HTML and derive nothing.
// ------------------------------------------------------------------

function round1(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  // A hair below zero rounds to -0, which a strict
  // equality check counts as a different leaf from 0
  // while JSON prints both as 0 — a model carrying -0
  // fails its own JSON round-trip (the M8.3 golden
  // failure, CI #266). Zero is zero: normalise it here,
  // in the one helper every model number passes through.
  return rounded === 0 ? 0 : rounded;
}

function count(value: number): string {
  return value.toLocaleString("en-GB");
}

// A filed percentage, printed as published (the broadband
// brain's own form): at most two decimal places, no
// trailing zeros (100, 99.29, 97.9).
function sharePct(value: number): string {
  return String(Math.round(value * 100) / 100);
}

// The nice-step rule (founder ruling, 20 Nov 2026): axis
// steps are 1, 2 or 5 × 10^n — the smallest such step
// that is not finer than the raw division asks for.
function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) {
    if (m * pow >= raw) return m * pow;
  }
  return 10 * pow;
}

// SVG text anchors by position, so a label at the plot's
// edge grows inward and never leaves the viewBox (the
// Master's centre-anchored labels sit mid-plot; the rule
// is the model's answer where the sample never goes).
function anchorFor(x: number): "start" | "middle" | "end" {
  if (x < 110) return "start";
  if (x > 650) return "end";
  return "middle";
}

// One bars block with the kit's fill rule applied: the
// first row attaining the largest width is full-strength,
// every other row the pale tint.
function barsBlock(
  title: string,
  rows: { label: string; widthPct: number; value: string }[],
  caption: string,
): ReportBlock {
  const max = Math.max(0, ...rows.map((row) => row.widthPct));
  let strongUsed = false;
  return {
    type: "bars",
    title,
    rows: rows.map((row) => {
      const strong = !strongUsed && max > 0 && round1(row.widthPct) === round1(max);
      if (strong) strongUsed = true;
      return {
        label: row.label,
        widthPct: Math.min(100, Math.max(0, round1(row.widthPct))),
        value: row.value,
        strong,
      };
    }),
    caption,
  };
}

// The decile in words, on the IMD loader's own
// deterministic rendering (loaders/load-imd.mjs): deciles
// 1–5 "among the more deprived …", 6–10 "among the less
// deprived …". The report prints no IMD score, no rank
// and no bare decile figure in the demographics block
// (carve-out X1/X5, D26) — the lead line is the bundle's
// own served summary, and the domains take this same
// words form.
function decileWords(decile: number): string {
  return decile <= 5
    ? `among the more deprived ${decile * 10} percent of areas in England`
    : `among the less deprived ${(11 - decile) * 10} percent of areas in England`;
}

function category(bundle: NearbyBundle, key: NearbyCategory): CategoryAnswer | null {
  if (bundle.kind !== "distances") return null;
  return bundle.categories.find((c) => c.category === key) ?? null;
}

// One category's place rows, in the bundle's own order.
// The distance pill carries its unit (BUG-042: the sample's
// identical pill prints "0.3 mi"; formatMiles returns the
// bare number by design, for the pill contexts that add
// their own unit — the report's pills add theirs here).
// The pill also carries its colour band (print-check
// item 8): the results page's own distanceBand rules for
// the row's family — schools 1/2 miles (primary) and
// 2/3 miles (secondary), hospitals 5/10,
// everything else 0.5/1.5 — computed here from the filed
// miles, so the web report and the PDF colour the chip
// exactly as the results page colours its own.
function placeRows(
  answer: CategoryAnswer,
  extra?: (place: NearbyPlace) => string[],
  family: DistanceFamily = "everyday",
  // BUG-250 (24 Nov 2026): places of worship carry their
  // religion as the detail — served lowercase ("christian")
  // from the register. The free page already renders it
  // through worshipDetailDisplay (lib/results.ts); the
  // report applies the same display here, at the one call
  // site that serves the kind.
  detailDisplay?: "worship",
): ReportRow[] {
  return answer.places.map((place) => ({
    name: place.name,
    detail:
      detailDisplay === "worship" && place.detail
        ? worshipDetailDisplay(place.detail)
        : place.detail,
    tag: null,
    dist: `${formatMiles(place.miles)} mi`,
    distBand: distanceBand(family, place.miles),
    extra: extra ? extra(place) : [],
  }));
}

// A category's non-"within" sentence: an absence finding
// (the empty states) prints bold only, on the format's
// rule; a coverage state (not filed) prints as a plain
// named line — it is a statement about our data, not a
// finding about the area. Either way the line stands
// alone in the report, so it is composed as a sentence
// (BUG-065), and the none-within form is recomposed from
// its parts WITHOUT the basis parenthesis: the basis is
// explanation, and explanation sits in the note style or
// in Section 10's Distances note, never inside a finding
// at body size (BUG-050(i)). The recomposition is at the
// site's one-decimal precision, never the brain's raw
// line — the results page's rule (BUG-014), extended to
// the report by the founder's ruling of 20 Nov 2026.
// The brain's line itself is untouched.
function stateLine(answer: CategoryAnswer): ReportBlock | null {
  if (answer.state === "within" || answer.line === null) return null;
  if (answer.state === "empty" || answer.state === "empty-map" || answer.state === "none-within") {
    const text =
      answer.state === "none-within" && answer.beyondNearest
        ? `None within ${answer.category === "ev-chargers" || answer.category === "schools-secondary" || answer.category === "sixth-forms" ? 5 : 2} miles — nearest is ${answer.beyondNearest.name}, ${formatMiles(answer.beyondNearest.miles)} miles away.`
        : sentenceLine(answer.line);
    return { type: "boldLine", text };
  }
  return { type: "line", text: sentenceLine(answer.line) };
}

function section(number: number, title: string, blocks: ReportBlock[]): ReportSectionView {
  // BUG-114 (founder ruling 22 Nov 2026, superseding
  // BUG-052 for this point): a small-print "How we check"
  // link line closes each section, naming that section's
  // own page(s) from REPORT_SECTION_CHECK_LINKS — the
  // links block renders exactly that small-print form.
  // Section 10's list stays as the complete index.
  // Sections with no mapped pages (9 and 10) gain no line.
  const hrefs = REPORT_SECTION_CHECK_LINKS[number] ?? [];
  if (hrefs.length === 0) return { number, title, blocks };
  return {
    number,
    title,
    blocks: [
      ...blocks,
      {
        type: "links" as const,
        links: hrefs.map((href) => ({ label: CHECK_PAGES[href].name, href })),
      },
    ],
  };
}

// The rung-1/2 payload extractions. The report route only
// ever resolves a home or a whole postcode, so the wider-
// area and no-location bundle variants never reach the
// builder; where a brain serves a named state instead of
// its payload, the section renders that state.
function areaSections(input: ReportInput): AreaSections | null {
  return input.area.kind === "area-bundle" ? input.area.sections : null;
}

type FloodServed = Extract<FloodBundle, { kind: "flood" }>["flood"];

function floodServed(input: ReportInput): FloodServed | null {
  return input.flood.kind === "flood" ? input.flood.flood : null;
}

function floodStateLine(input: ReportInput): string | null {
  return input.flood.kind === "flood" ? null : input.flood.flood.reason;
}

// The certificates that are this home's own, where the
// postcode's certificates filed under the home's own
// address: a conservative starts-with match on the
// normalised address (the register's address against the
// resolution's label, then its number-and-street key).
// No match, no claim — the masthead and Section 1 simply
// carry no certificate facts for the home. Section 9
// reads the whole set (a home can hold two certificates
// that disagree); the masthead's certificate is the
// first of them.
function matchedCertificates(
  resolution: AddressResolution,
  certificates: ServedCertificate[],
): ServedCertificate[] {
  if (resolution.rung !== 1) return [];
  const address = resolution.address;
  const norm = (value: string) =>
    value
      .toUpperCase()
      .replace(/[^A-Z0-9 ]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const label = norm(address.label);
  const streetKey = norm(`${address.paon} ${address.street}`);
  return certificates.filter((cert) => {
    const certAddress = norm(cert.address);
    if (certAddress === label || certAddress.startsWith(`${label} `)) return true;
    return streetKey.length > 3 && certAddress.startsWith(streetKey);
  });
}

function matchedCertificate(
  resolution: AddressResolution,
  certificates: ServedCertificate[],
): ServedCertificate | null {
  return matchedCertificates(resolution, certificates)[0] ?? null;
}

// The newest of a home's certificates by registration
// date — the register's latest word on the home, which
// is the certificate Section 9's heating and improvement
// questions read. A certificate with no filed date sorts
// below every dated one.
function newestCertificate(certificates: ServedCertificate[]): ServedCertificate | null {
  let best: ServedCertificate | null = null;
  for (const cert of certificates) {
    if (!best || (cert.registrationDate ?? "") > (best.registrationDate ?? "")) best = cert;
  }
  return best;
}

// ------------------------------------------------------------------
// Masthead and the grouped short version
// ------------------------------------------------------------------

function buildMasthead(input: ReportInput, cert: ServedCertificate | null): ReportView["masthead"] {
  const { resolution, sold } = input;
  const meta: { label: string; value: string }[] = [];
  let title: string;
  let addressLine: string | null = null;
  if (resolution.rung === 1) {
    const address = resolution.address;
    title = address.label;
    const place = [address.locality, address.town]
      .filter((part): part is string => part !== null && part !== "")
      .map((part) => displayText(part))
      .join(", ");
    addressLine = place ? `${place} ${address.postcode}` : address.postcode;
    if (cert?.dwellingType) meta.push({ label: "Property", value: cert.dwellingType });
    if (cert?.floorAreaSqM !== null && cert?.floorAreaSqM !== undefined)
      meta.push({ label: "Floor area", value: `${cert.floorAreaSqM} m²` });
    if (sold.kind === "sold-prices" && "ownHistory" in sold && sold.ownHistory.length > 0) {
      const last = sold.ownHistory[0];
      meta.push({ label: "Last sale", value: formatPounds(last.price) });
      // The strip's sale date takes the sample's short
      // form ("22 Mar 2022", BUG-053); prose dates keep
      // the full month.
      meta.push({ label: "Sale date", value: formatShortFiledDate(last.date) });
    }
  } else if (resolution.rung === 2) {
    title = resolution.directory.postcode;
    addressLine = "The whole postcode";
    if (cert?.dwellingType) meta.push({ label: "Property", value: cert.dwellingType });
  } else {
    // Rung 3/4 resolutions never reach the report (the
    // route resolves homes and postcodes only); the
    // generic form keeps the builder total.
    title = "Detailed report";
  }
  const prepared = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(input.now);
  // The strip's fifth cell (BUG-053): the Report date, in
  // the sample's arrangement — the full-month date the
  // prepared line carries, as a meta cell of its own. The
  // preparedLine itself stays in the model: the PDF
  // cover's facts date is taken from it, exactly as
  // before; only the masthead's small line under the
  // strip is gone (the renderer no longer prints it).
  meta.push({ label: "Report date", value: prepared });
  const postcode =
    resolution.rung === 1 || resolution.rung === 2 ? resolution.directory.postcode : "";
  return {
    brandLine: "Check My Next Home · Detailed Report",
    title,
    addressLine,
    meta,
    preparedLine: postcode ? `Prepared ${prepared} · ${postcode}` : `Prepared ${prepared}`,
  };
}

function nearestOf(answer: CategoryAnswer | null): { name: string; miles: number } | null {
  if (!answer) return null;
  if (answer.places.length > 0)
    return { name: answer.places[0].name, miles: answer.places[0].miles };
  return answer.beyondNearest;
}

function buildShortVersion(
  input: ReportInput,
  cert: ServedCertificate | null,
): ReportView["shortVersion"] {
  const { nearby, flood, area, sold, crime } = input;
  const groups: { heading: string; lines: ReportRichLine[] }[] = [];
  const add = (heading: string, lines: (ReportRichLine | null)[]) => {
    const kept = lines.filter((line): line is ReportRichLine => line !== null && line.length > 0);
    if (kept.length > 0) groups.push({ heading, lines: kept });
  };
  const rung1 = input.resolution.rung === 1;

  // Price & sold history. The median bullet leads with
  // the median figure (the founder's ruling on BUG-040:
  // the brain's served median line is a continuation
  // fragment that never states the figure — it is not
  // lifted; the bullet is composed from the figure, the
  // count and the span).
  const priceLines: (ReportRichLine | null)[] = [];
  if (sold.kind === "sold-prices") {
    if ("soldPrices" in sold) {
      priceLines.push([seg(sentenceLine(sold.soldPrices.reason))]);
    } else {
      if (sold.rung === 1 && sold.ownHistory.length > 0) {
        const last = sold.ownHistory[0];
        priceLines.push([
          seg("Last sold for "),
          boldSeg(`${formatPounds(last.price)} on ${formatFiledDate(last.date)}`),
          seg(
            sold.ownHistory.length === 1 && last.newBuild
              ? " — its first recorded sale as a new build."
              : ".",
          ),
        ]);
      }
      const median = sold.median;
      if (median.state === "served" && median.value !== null) {
        priceLines.push([
          seg("Postcode median (category A sales): "),
          boldSeg(formatPounds(median.value)),
          seg(
            median.spanFrom && median.spanTo
              ? `, over ${count(median.counted)} counted sales spanning ${formatShortFiledDate(median.spanFrom)} to ${formatShortFiledDate(median.spanTo)}.`
              : `, over ${count(median.counted)} counted sales.`,
          ),
        ]);
      } else if (median.line) {
        priceLines.push([seg(sentenceLine(median.line))]);
      } else if (sold.stateLine) {
        priceLines.push([seg(sentenceLine(sold.stateLine))]);
      }
    }
  } else {
    priceLines.push([seg(sentenceLine(sold.soldPrices.reason))]);
  }
  add("Price & sold history", priceLines);

  // Education.
  const primaryAnswer = category(nearby, "schools-primary");
  const secondaryAnswer = category(nearby, "schools-secondary");
  const primary = nearestOf(primaryAnswer);
  const secondaryPlaces = secondaryAnswer?.places ?? [];
  const secondary = nearestOf(secondaryAnswer);
  const selectiveSchools = secondaryAnswer?.selectiveSchools ?? [];
  const educationLines: (ReportRichLine | null)[] = [
    primary
      ? [
          seg("Nearest primary: "),
          boldSeg(`${primary.name}, ${formatMiles(primary.miles)} miles`),
          seg("."),
        ]
      : null,
    secondaryPlaces.length > 0
      ? [
          seg("Nearest secondary: "),
          seg(`${secondaryPlaces[0].name}, `),
          boldSeg(`${formatMiles(secondaryPlaces[0].miles)} miles`),
          ...(secondaryPlaces[1]
            ? [
                seg(`; ${secondaryPlaces[1].name} `),
                boldSeg(`${formatMiles(secondaryPlaces[1].miles)} miles`),
              ]
            : []),
          seg("."),
        ]
      : secondary
        ? [
            seg("Nearest secondary: "),
            boldSeg(`${secondary.name}, ${formatMiles(secondary.miles)} miles`),
            seg("."),
          ]
        : null,
    selectiveSchools.length > 0
      ? [
          // BUG-108: every selective secondary within the
          // grammar search, nearest first, each with its
          // distance. BUG-220: the bullet carries the
          // Master's lead ("Selective schools within 10
          // miles:") and lists the nearest five only
          // (BUG-140) — the count line below states the
          // true total where the list is cut.
          seg(`Selective schools within ${SELECTIVE_SEARCH_MILES} miles: `),
          ...selectiveSchools
            .slice(0, SELECTIVE_LIST_SIZE)
            .flatMap((school, index) => [
              seg(index === 0 ? `${school.name}, ` : `; ${school.name}, `),
              boldSeg(`${formatMiles(school.miles)} miles`),
            ]),
          seg(" — "),
          boldSeg("Grammar school"),
          seg(", entry by test."),
        ]
      : secondaryAnswer?.nearestSelectiveLine
        ? [seg(sentenceLine(secondaryAnswer.nearestSelectiveLine))]
        : null,
    // BUG-220 (BUG-140): where the selective list is cut
    // at the nearest five, a count line states the true
    // total within the grammar search, so the cap never
    // reads as the whole picture.
    selectiveSchools.length > SELECTIVE_LIST_SIZE
      ? [
          seg(
            `There are ${count(selectiveSchools.length)} selective schools within ${SELECTIVE_SEARCH_MILES} miles of ${rung1 ? "this home" : "this postcode"} — the ${SELECTIVE_LIST_SIZE} nearest are shown.`,
          ),
        ]
      : null,
  ];
  add("Education", educationLines);

  // Health.
  const gp = nearestOf(category(nearby, "gp"));
  const dentist = nearestOf(category(nearby, "dentist"));
  const pharmacy = nearestOf(category(nearby, "pharmacy"));
  const aeAnswer = category(nearby, "ae");
  add("Health", [
    gp
      ? [seg("GP surgery "), boldSeg(`${formatMiles(gp.miles)} miles`), seg(` — ${gp.name}.`)]
      : null,
    dentist && pharmacy
      ? [
          seg("NHS dentist "),
          boldSeg(`${formatMiles(dentist.miles)} miles`),
          seg(" and pharmacy "),
          boldSeg(`${formatMiles(pharmacy.miles)} miles`),
          seg("."),
        ]
      : dentist
        ? [
            seg("NHS dentist "),
            boldSeg(`${formatMiles(dentist.miles)} miles`),
            seg(` — ${dentist.name}.`),
          ]
        : pharmacy
          ? [
              seg("Pharmacy "),
              boldSeg(`${formatMiles(pharmacy.miles)} miles`),
              seg(` — ${pharmacy.name}.`),
            ]
          : null,
    // The A&E absence bullet carries its subject (BUG-041:
    // the brain's none-within line is a subjectless
    // continuation for its labelled results-page block;
    // the report composes its own, with the hospital and
    // its distance in bold, on the sample's form).
    aeAnswer && aeAnswer.state === "none-within" && aeAnswer.beyondNearest
      ? [
          seg("No A&E within 2 miles — nearest is "),
          boldSeg(
            `${aeAnswer.beyondNearest.name}, ${formatMiles(aeAnswer.beyondNearest.miles)} miles`,
          ),
          seg("."),
        ]
      : aeAnswer && aeAnswer.state === "within" && aeAnswer.places.length > 0
        ? [
            seg("A&E "),
            boldSeg(`${formatMiles(aeAnswer.places[0].miles)} miles`),
            seg(` — ${aeAnswer.places[0].name}.`),
          ]
        : null,
  ]);

  // What's nearby.
  const station = nearestOf(category(nearby, "station"));
  const supermarket = category(nearby, "supermarket");
  const park = nearestOf(category(nearby, "parks"));
  const library = nearestOf(category(nearby, "libraries"));
  add("What's nearby", [
    station
      ? [seg(`${station.name} `), boldSeg(`${formatMiles(station.miles)} miles`), seg(".")]
      : null,
    supermarket && supermarket.places.length > 0
      ? [
          ...supermarket.places.flatMap((place, index) => [
            seg(`${index > 0 ? "; " : ""}${place.name} `),
            boldSeg(`${formatMiles(place.miles)} miles`),
          ]),
          seg("."),
        ]
      : null,
    park && library
      ? [
          seg(`${park.name} `),
          boldSeg(`${formatMiles(park.miles)} miles`),
          seg("; library "),
          boldSeg(`${formatMiles(library.miles)} miles`),
          seg("."),
        ]
      : park
        ? [seg(`${park.name} `), boldSeg(`${formatMiles(park.miles)} miles`), seg(".")]
        : library
          ? [seg("Library "), boldSeg(`${formatMiles(library.miles)} miles`), seg(".")]
          : null,
  ]);

  // Risks. Flood bullets compose from each layer's own
  // served state (BUG-040(iii)): the likelihood layer in
  // the sample's short form, the zones layer by its
  // point state, surface water by its nearest edges. The
  // crime bullet is BUG-049's composition: the sample's
  // wording, built from the served figures, the England
  // figure folded in as the bullet's second sentence.
  const riskLines: (ReportRichLine | null)[] = [];
  if (flood.kind === "flood") {
    for (const layer of flood.flood.layers) {
      if (layer.pointState === "not-filed") {
        riskLines.push([seg(sentenceLine(layer.line))]);
      } else if (layer.layer === "rofrs") {
        if (layer.pointState === "inside" && layer.covering) {
          riskLines.push([
            seg("Flood from rivers & sea: "),
            boldSeg(layer.covering.displayLabel),
            seg("."),
          ]);
        } else {
          const nearestEdge = layer.proximity[0] ?? layer.beyondNearest;
          riskLines.push([
            seg("Flood from rivers & sea: "),
            boldSeg("no band at this point"),
            seg(
              nearestEdge
                ? ` — nearest ${nearestEdge.displayLabel} band edge ${formatMiles(nearestEdge.miles)} miles away.`
                : ".",
            ),
          ]);
        }
      } else if (layer.layer === "flood_zone") {
        if (layer.pointState === "inside" && layer.covering) {
          riskLines.push([
            seg(
              `Flood zones for planning: ${rung1 ? "this home is in " : "the postcode point is in "}`,
            ),
            boldSeg(layer.covering.displayLabel),
            seg("."),
          ]);
        } else {
          riskLines.push([seg(sentenceLine(layer.line))]);
        }
      } else if (layer.layer === "rofsw") {
        if (layer.pointState === "inside" && layer.covering) {
          riskLines.push([
            seg("Surface water: "),
            boldSeg(layer.covering.displayLabel),
            seg(" band at this point."),
          ]);
        } else if (layer.proximity.length > 0) {
          // The short version states the home's own
          // standing only (BUG-066): the nearest-band
          // distances are Section 8's and the flood
          // page's material — a bullet that opens with
          // another band's distance misstates the home's
          // position before it states it.
          riskLines.push([seg("Surface water: "), boldSeg("no band at this point"), seg(".")]);
        } else {
          riskLines.push([seg(sentenceLine(layer.line))]);
        }
      } else {
        riskLines.push([seg(sentenceLine(layer.line))]);
      }
    }
  } else {
    riskLines.push([seg(sentenceLine(flood.flood.reason))]);
  }
  if (crime.kind === "crime" && crime.crime.state === "served") {
    const served = crime.crime;
    const crimeLine: ReportRichLine = [
      seg("Crime: "),
      boldSeg(`${count(served.total)} incidents`),
      seg(
        ` within 1 mile, ${monthName(served.windowFrom).slice(0, 3)} ${monthYear(served.windowFrom)}–${monthName(served.windowTo).slice(0, 3)} ${monthYear(served.windowTo)}.`,
      ),
    ];
    if (served.perHead) {
      crimeLine.push(
        seg(
          ` ${per1000Text(served.perHead.per1000)} recorded crimes for every 1,000 residents here`,
        ),
      );
      if (served.englandFigure) {
        crimeLine.push(
          seg(
            `; across England, the figure is ${per1000Text(served.englandFigure.englandPer1000)}.`,
          ),
        );
      } else {
        crimeLine.push(seg("."));
      }
    }
    riskLines.push(crimeLine);
  }
  add("Risks", riskLines);

  // Home, costs & energy. Each bullet composes from the
  // section's served figures where the report holds them
  // (the home's own certificate, the council's Band D,
  // the deprivation words form, the gigabit share); the
  // served headline line, sentence-cased, is the fallback
  // — never the raw fragment (BUG-040(v)).
  if (area.kind === "area-bundle") {
    const sections = area.sections;
    const bandD = sections.councilTax.bands.find((band) => band.band === "D");
    add("Home, costs & energy", [
      cert && cert.band !== null && cert.rating !== null
        ? [
            seg("Energy rating "),
            boldSeg(`Band ${cert.band} (score ${cert.rating})`),
            seg(
              cert.potentialBand
                ? `, with potential to reach ${cert.potentialBand}${cert.potentialRating !== null ? ` (${cert.potentialRating})` : ""}.`
                : ".",
            ),
            ...(cert.energyCosts
              ? [seg(` Estimated energy cost about ${cert.energyCosts.currentAnnualLabel} a year.`)]
              : []),
          ]
        : sections.epc.line
          ? [seg(sentenceLine(sections.epc.line))]
          : null,
      bandD
        ? [
            seg("Council tax Band D: "),
            boldSeg(`${bandD.labelPence} a year`),
            seg(` (${bandD.monthlyLabelPence} a month).`),
          ]
        : sections.councilTax.line
          ? [seg(sentenceLine(sections.councilTax.line))]
          : null,
      sections.imd.state === "served" && sections.imd.decile !== null
        ? [
            seg("Deprivation: "),
            boldSeg(decileWords(sections.imd.decile)),
            seg(" (Indices of Deprivation 2025)."),
          ]
        : sections.imd.line
          ? [seg(sentenceLine(sections.imd.line))]
          : null,
      sections.broadband.state === "served" && sections.broadband.gigabitCapablePct !== null
        ? [
            seg(
              sections.broadband.gigabitCapablePct >= 100
                ? "Gigabit-capable broadband is available at this postcode."
                : `Gigabit-capable broadband is available to ${pctText(sections.broadband.gigabitCapablePct)}% of premises in this postcode.`,
            ),
          ]
        : sections.broadband.line
          ? [seg(sentenceLine(sections.broadband.line))]
          : null,
    ]);
  }

  return groups.length > 0 ? { groups } : null;
}

// The crime per-1,000 figure in the brain's own text form
// (lib/crime.ts's per1000Text, mirrored: the report
// composes its sentences from the served number, in the
// same words the brain would print).
function per1000Text(value: number): string {
  return value === 0 ? "0" : value.toFixed(1);
}

// A percentage in the area brain's own text form
// (lib/area-bundle.ts's fmtPct, mirrored).
function pctText(value: number): string {
  return String(Math.round(value * 100) / 100);
}

// ------------------------------------------------------------------
// Section 1 — Price & this home; Section 2 — Sold prices nearby
// ------------------------------------------------------------------

function saleRow(sale: ServedSale): string[] {
  return [
    formatFiledDate(sale.date),
    formatPounds(sale.price),
    sale.propertyType ? (PROPERTY_TYPE_LABELS[sale.propertyType] ?? sale.propertyType) : "—",
    sale.tenure ? (TENURE_LABELS[sale.tenure] ?? sale.tenure) : "—",
    sale.newBuild === null ? "—" : sale.newBuild ? "Yes" : "No",
  ];
}

// A price difference with its sign carried in words'
// form: "+£25,000", "−£10,000", "£0" for no change.
function signedPounds(value: number): string {
  if (value === 0) return "£0";
  return value > 0 ? `+${formatPounds(value)}` : `−${formatPounds(-value)}`;
}

// The time between two filed sale dates, in the sample's
// plain form: whole years and months ("3 years",
// "2 years 3 months", "8 months", "Less than a month").
function heldText(fromIso: string, toIso: string): string {
  const from = new Date(`${fromIso.slice(0, 10)}T00:00:00Z`);
  const to = new Date(`${toIso.slice(0, 10)}T00:00:00Z`);
  let months =
    (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
  if (to.getUTCDate() < from.getUTCDate()) months -= 1;
  if (months <= 0) return "Less than a month";
  const years = Math.floor(months / 12);
  const rest = months % 12;
  const parts: string[] = [];
  if (years > 0) parts.push(`${years} year${years === 1 ? "" : "s"}`);
  if (rest > 0) parts.push(`${rest} month${rest === 1 ? "" : "s"}`);
  return parts.join(" ");
}

// The annual growth between two consecutive filed sales
// of the same home: the compound rate that carries the
// earlier price to the later one over the years between
// their dates — arithmetic over the two filed facts,
// nothing else. Unmeasurable pairs (no time between the
// sales, no earlier price) print the sample's "—".
function annualGrowthText(previous: ServedSale, sale: ServedSale): string {
  const days =
    (Date.parse(`${sale.date.slice(0, 10)}T00:00:00Z`) -
      Date.parse(`${previous.date.slice(0, 10)}T00:00:00Z`)) /
    86_400_000;
  if (!(days > 0) || previous.price <= 0) return "—";
  const years = days / 365.25;
  const pct = (Math.pow(sale.price / previous.price, 1 / years) - 1) * 100;
  if (!Number.isFinite(pct)) return "—";
  const sign = pct > 0 ? "+" : pct < 0 ? "−" : "";
  return `${sign}${Math.abs(pct).toFixed(1)}%`;
}

function tickLabel(value: number): string {
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    return `£${Number.isInteger(m) ? String(m) : m.toFixed(1)}m`;
  }
  if (value >= 1000) {
    const k = value / 1000;
    return `£${Number.isInteger(k) ? String(k) : k.toFixed(1)}k`;
  }
  return `£${value}`;
}

// The sold-prices dot plot: one dot per counted sale on a
// linear £ axis padded to round ticks, the median as a
// dashed line, the home's last sale (rung 1) as the brass
// dot on the axis. Dots sharing a 12px column stack
// upward in 14px rows; the viewBox grows by one row-step
// for every stack row beyond the Master's two, so no dot
// is ever thinned, binned or hidden — the caption
// promises one dot per counted sale. Built only where a
// median is served: at 1–4 counted sales the section's
// "too few for a median" line stands alone (founder
// ruling, 20 Nov 2026).
function buildDotPlot(args: {
  postcode: string;
  countedSales: ServedSale[];
  medianValue: number;
  counted: number;
  spanFrom: string | null;
  spanTo: string | null;
  homePrice: number | null;
}): ReportDotPlotModel | null {
  const { postcode, countedSales, medianValue, counted } = args;
  if (countedSales.length === 0) return null;
  const prices = countedSales.map((sale) => sale.price);
  const extent = args.homePrice !== null ? [...prices, args.homePrice] : prices;
  const min = Math.min(...extent);
  const max = Math.max(...extent);
  const step = niceStep((max - min) / 4);
  let axisMin = Math.floor(min / step) * step;
  let axisMax = Math.ceil(max / step) * step;
  if (axisMin === min) axisMin -= step;
  if (axisMax === max) axisMax += step;
  if (axisMax <= axisMin) axisMax = axisMin + step;
  const x = (price: number) => round1(30 + ((price - axisMin) / (axisMax - axisMin)) * 700);
  const columns = new Map<number, number>();
  const placed = [...countedSales]
    .sort((a, b) => a.price - b.price)
    .map((sale) => {
      const px = x(sale.price);
      const key = Math.round(px / 12);
      const level = columns.get(key) ?? 0;
      columns.set(key, level + 1);
      return { x: px, level };
    });
  const maxStack = Math.max(1, ...columns.values());
  const topPad = Math.max(0, maxStack - 2) * 14;
  const axisY = 58 + topPad;
  const medianX = x(medianValue);
  const homeX = args.homePrice !== null ? x(args.homePrice) : null;
  const ticks: ReportDotPlotModel["ticks"] = [];
  for (let value = axisMin; value <= axisMax; value += step) {
    ticks.push({
      x: x(value),
      label: tickLabel(value),
      anchor: value === axisMax ? ("end" as const) : ("middle" as const),
    });
  }
  const onMedian = args.homePrice !== null && args.homePrice === medianValue;
  let caption = `Each dot is one of the ${counted} counted recorded sales in this postcode (category A)`;
  if (args.spanFrom && args.spanTo)
    caption += `, spanning ${formatFiledDate(args.spanFrom)} to ${formatFiledDate(args.spanTo)}`;
  caption += `. The dashed line is the postcode median, ${formatPounds(medianValue)}.`;
  if (maxStack > 1)
    caption +=
      " Dots at the same or nearly the same price stack above the line, so every sale stays visible.";
  if (args.homePrice !== null)
    caption += onMedian
      ? " This home's sale, the brass dot, sits on the median line."
      : " This home's sale is the brass dot.";
  let ariaLabel = `Dot plot of the ${counted} counted recorded sales in postcode ${postcode}. The dashed line is the postcode median, ${formatPounds(medianValue)}.`;
  if (args.homePrice !== null)
    ariaLabel += ` This home's sale, ${formatPounds(args.homePrice)}, is the large brass dot${onMedian ? ", on the median line" : ""}.`;
  return {
    title:
      args.homePrice !== null
        ? `Where this home sits — recorded sales in postcode ${postcode}`
        : `Recorded sales in postcode ${postcode}`,
    height: 118 + topPad,
    axisY,
    tickY: axisY + 50,
    medianLine: `Median value ${formatPounds(medianValue)} — the middle recorded sale price in this postcode, from the ${counted} counted sales. Not a valuation of this home.`,
    median: {
      x: medianX,
      lineY1: 18 + topPad,
      lineY2: axisY + 26,
    },
    dots: placed.map((dot) => ({ x: dot.x, y: axisY - 14 * dot.level })),
    home:
      homeX !== null && args.homePrice !== null
        ? {
            x: homeX,
            y: axisY,
            label: `This home — ${formatPounds(args.homePrice)}`,
            anchor: anchorFor(homeX),
            labelY: axisY + 32,
          }
        : null,
    ticks,
    caption,
    ariaLabel,
  };
}

function section1(input: ReportInput, cert: ServedCertificate | null): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const { sold } = input;
  if (sold.kind !== "sold-prices" || "soldPrices" in sold) {
    blocks.push({ type: "line", text: sold.soldPrices.reason });
    return section(1, "Price & this home", blocks);
  }
  if (sold.rung === 2) {
    // A postcode report: Section 1 carries the postcode's
    // own recorded sales (Section 2 carries the median
    // form), so no part of the section is a blank.
    blocks.push({
      type: "intro",
      text: `Every recorded sale filed for this postcode, newest first — category A and category B sales together, as HM Land Registry publishes them.`,
    });
    if (sold.stateLine) blocks.push({ type: "boldLine", text: sold.stateLine });
    if (sold.recentSales.length > 0) {
      blocks.push({
        type: "table",
        head: ["Address", "Sale date", "Sale price", "Type", "Tenure", "New build"],
        rows: sold.recentSales.map((sale) => [sale.address, ...saleRow(sale)]),
        align: ["left", "left", "right", "left", "left", "left"],
      });
    }
    return section(1, "Price & this home", blocks);
  }
  const history = sold.ownHistory;
  if (history.length === 0) {
    if (sold.ownLine) blocks.push({ type: "line", text: sold.ownLine });
    blocks.push({ type: "note", text: sold.ownExplainer });
    // The M8.9 additions stand even here: the checklist's
    // sale-record items read "not stated" without a sale,
    // and the council tax, EPC and flood facts are this
    // home's either way.
    blocks.push(...section1Additions(input, cert, null));
    return section(1, "Price & this home", blocks);
  }
  const last = history[0];
  const previous = history.length > 1 ? history[1] : null;
  // The sample's four tiles and five-column history table
  // (BUG-045, the founder-commissioned parity audit of
  // 21 Nov 2026 restoring the sample's form over the M8.1
  // carve-out's two-tile form): the Change and Held tiles
  // and the table's three right-hand columns are plain
  // arithmetic over this home's OWN consecutive filed
  // sales — the difference between two recorded prices,
  // the time between two recorded dates, and that
  // difference spread evenly over the years between
  // them. No index, no adjustment, no other home's sale
  // enters any of them, and a first recorded sale shows
  // the sample's honest "—" with its reason, exactly as
  // the sample's own single-sale home does.
  blocks.push({
    type: "tiles",
    tiles: [
      {
        label: "Last sale",
        value: formatPounds(last.price),
        sub: `${formatShortFiledDate(last.date)} · HM Land Registry`,
      },
      {
        label: "Times sold",
        value: String(history.length),
        sub:
          history.length === 1
            ? "Only recorded sale found for this address"
            : `${history.length} recorded sales found for this address`,
      },
      {
        label: "Change since previous sale",
        value: previous ? signedPounds(last.price - previous.price) : "—",
        sub: previous
          ? `Previous sale ${formatPounds(previous.price)} on ${formatShortFiledDate(previous.date)}`
          : "First recorded sale — no previous sale to compare",
      },
      {
        label: "Held by last owner",
        value: previous ? heldText(previous.date, last.date) : "—",
        sub: previous
          ? `${formatShortFiledDate(previous.date)} to ${formatShortFiledDate(last.date)}`
          : last.newBuild
            ? `New build — the ${last.date.slice(0, 4)} sale was its first`
            : "Only recorded sale — no previous owner to measure",
      },
    ],
  });
  const bullets: ReportRichLine[] = [];
  const typeParts = [
    cert?.dwellingType
      ? cert.dwellingType.charAt(0).toLowerCase() + cert.dwellingType.slice(1)
      : last.propertyType
        ? (PROPERTY_TYPE_LABELS[last.propertyType]?.toLowerCase() ?? null)
        : null,
    last.tenure ? (TENURE_LABELS[last.tenure]?.toLowerCase() ?? null) : null,
    cert?.floorAreaSqM != null ? `${cert.floorAreaSqM} m²` : null,
  ].filter((part): part is string => part !== null);
  if (typeParts.length > 0) bullets.push([boldSeg("Type:"), seg(` ${typeParts.join(", ")}.`)]);
  const earliest = history[history.length - 1];
  if (earliest.newBuild)
    bullets.push([
      boldSeg("Built:"),
      seg(` new build, first sold in ${earliest.date.slice(0, 4)}.`),
    ]);
  bullets.push([
    boldSeg("Recorded sales for this address:"),
    seg(history.length === 1 ? " one — the sale below." : ` ${history.length} — the sales below.`),
  ]);
  blocks.push({ type: "richList", items: bullets });
  blocks.push({
    type: "table",
    head: ["Sale date", "Sale price", "Price change", "Years held", "Annual growth"],
    rows: history.map((sale, index) => {
      const prev = history[index + 1] ?? null;
      return [
        formatShortFiledDate(sale.date),
        formatPounds(sale.price),
        prev
          ? signedPounds(sale.price - prev.price)
          : `— first recorded sale${sale.newBuild ? " (new build)" : ""}`,
        prev ? heldText(prev.date, sale.date) : "",
        prev ? annualGrowthText(prev, sale) : "",
      ];
    }),
    caption: sold.ownExplainer,
    boldColumns: [1],
    align: ["left", "right", "right", "left", "right"],
  });
  if (sold.building) {
    blocks.push({ type: "sub", text: `Sales in ${sold.building.building}` });
    // The building's middle price stands as a stat in its
    // own right (BUG-036): the counted line and the
    // explainer printed without the figure itself, so the
    // one number the block exists to give never appeared.
    // The form is Section 2's — the median as a tile,
    // labelled and scoped — printed only when the median
    // is served; the too-few and none-recorded states keep
    // their line alone.
    if (sold.building.median.state === "served" && sold.building.median.value !== null) {
      blocks.push({
        type: "tiles",
        tiles: [
          {
            label: "Building median",
            value: formatPounds(sold.building.median.value),
            sub: `Category A median for ${sold.building.building}`,
          },
        ],
      });
    }
    if (sold.building.median.line) blocks.push({ type: "line", text: sold.building.median.line });
    blocks.push({ type: "note", text: sold.building.median.explainer });
  }
  blocks.push(...section1Additions(input, cert, last));
  return section(1, "Price & this home", blocks);
}

// ------------------------------------------------------------------
// Section 1 additions (M8.9): the Material Information
// checklist, then the company-owner block — the section's
// closing pair, home reports only (section1's rung-2
// branch returns before either is built, and its
// sold-not-served branch carries its reason line alone).
// ------------------------------------------------------------------

// The two blocks, in the adopted order: checklist first,
// company block after it.
function section1Additions(
  input: ReportInput,
  cert: ServedCertificate | null,
  last: ServedSale | null,
): ReportBlock[] {
  return [...materialInformationBlocks(input, cert, last), ...companyOwnershipBlocks(input)];
}

// The Material Information checklist: the standard items,
// fixed at build time from facts the report already
// serves — tenure and property type from the sale record,
// council tax as served, the EPC rating and floor area
// from the home's own certificate, the flood standing
// from the flood bundle. Each item states its fact with
// its source, or is marked "not stated in the records we
// hold" — nothing stands on the list that we do not hold
// a fact for. The block is introduced as what the
// official records state about this home: it never reads
// as the seller's or the agent's material-information
// declaration for a listing, and its council tax item
// states the area's Band D average, never this home's
// own band (which no data we hold can state).
function materialInformationBlocks(
  input: ReportInput,
  cert: ServedCertificate | null,
  last: ServedSale | null,
): ReportBlock[] {
  const sections = areaSections(input);
  const notStated = (label: string): ReportRichLine => [
    boldSeg(`${label}:`),
    seg(" not stated in the records we hold."),
  ];
  const items: ReportRichLine[] = [];

  const tenureLabel = last?.tenure ? (TENURE_LABELS[last.tenure] ?? null) : null;
  items.push(
    tenureLabel && last
      ? [
          boldSeg("Tenure:"),
          seg(
            ` ${tenureLabel.toLowerCase()}, as recorded at this home's last recorded sale (${formatShortFiledDate(last.date)}) — HM Land Registry Price Paid Data.`,
          ),
        ]
      : notStated("Tenure"),
  );
  const typeLabel = last?.propertyType ? (PROPERTY_TYPE_LABELS[last.propertyType] ?? null) : null;
  items.push(
    typeLabel && last
      ? [
          boldSeg("Property type:"),
          seg(
            ` ${typeLabel.toLowerCase()}, as recorded at this home's last recorded sale (${formatShortFiledDate(last.date)}) — HM Land Registry Price Paid Data.`,
          ),
        ]
      : notStated("Property type"),
  );

  const tax = sections?.councilTax;
  items.push(
    tax && tax.state === "served" && tax.bandDAverageLabel
      ? [
          boldSeg("Council tax:"),
          seg(` the average Band D charge${tax.authority ? ` for ${tax.authority}` : ""} is `),
          boldSeg(`${tax.bandDAverageLabel} a year`),
          seg(
            `${tax.taxYear ? ` (${tax.taxYear})` : ""}. This is the area's Band D average — not this home's own band, and not its bill.`,
          ),
        ]
      : notStated("Council tax"),
  );

  items.push(
    cert && cert.band
      ? [
          boldSeg("Energy rating:"),
          seg(" "),
          boldSeg(`Band ${cert.band}${cert.rating !== null ? ` (score ${cert.rating})` : ""}`),
          seg(
            ", from the energy performance certificate recorded for this home on the official register.",
          ),
        ]
      : notStated("Energy rating"),
  );
  items.push(
    cert && cert.floorAreaSqM !== null
      ? [
          boldSeg("Floor area:"),
          seg(
            ` ${cert.floorAreaSqM} m², as recorded on the energy performance certificate for this home.`,
          ),
        ]
      : notStated("Floor area"),
  );

  items.push(floodStandingItem(input));

  return [
    { type: "sub", text: "Material information" },
    {
      type: "intro",
      text: "The standard material information items, as the official records we hold state them for this home. This is a summary of those records — not the seller's or the agent's material information declaration for a listing — and an item the records do not state is marked as not stated.",
    },
    { type: "richList", items },
  ];
}

// The checklist's flood item: the home's standing on each
// of the three filed layers — the covering band where the
// home sits inside one, the Zone 1 remainder named, the
// named absence forms otherwise. The layers' fuller
// reading (the nearest edges, the pictures, the basis)
// stays in Section 8 and on the flood-risk How-we-check
// page, which Section 10 links from this section.
function floodStandingItem(input: ReportInput): ReportRichLine {
  const served = floodServed(input);
  if (!served) return [boldSeg("Flood standing:"), seg(" not stated in the records we hold.")];
  const standing = (layer: ServedFloodLayer | undefined): ReportRichSegment[] => {
    if (!layer) return [seg("not stated in the records we hold")];
    if (layer.pointState === "inside" && layer.covering)
      return [boldSeg(layer.covering.displayLabel)];
    if (layer.pointState === "zone-1")
      return [boldSeg(layer.remainder?.displayLabel ?? "Flood Zone 1")];
    if (layer.pointState === "no-band-published") return [seg("no band published at this point")];
    if (layer.pointState === "below-lowest-band") return [seg("below the lowest mapped band")];
    return [seg("not filed yet")];
  };
  const byKind = (kind: ServedFloodLayer["layer"]) => served.layers.find((l) => l.layer === kind);
  return [
    boldSeg("Flood standing:"),
    seg(" rivers and sea — "),
    ...standing(byKind("rofrs")),
    seg("; surface water — "),
    ...standing(byKind("rofsw")),
    seg("; flood zones for planning — "),
    ...standing(byKind("flood_zone")),
    seg(" — Environment Agency flood data."),
  ];
}

// The company-owner block: the M6.13 brain's answer in
// full, at report depth (decision D32). The bundle
// carries the section only while COMPANY_OWNERSHIP_ENABLED
// is on — flag off, the key is absent and this builder
// adds nothing at all, not a placeholder. While the flag
// is on: the lead answer; each of the home's own titles
// with its proprietor as filed, its title number and its
// Companies House snapshot as published, with source and
// date; a company-held building title only under its own
// labelled line, never as this home's answer; the
// licence attribution; and the brain's explainer, which
// carries the No's three caveats every time it serves.
// Public exposure still waits on HMLR's clause-3.2 answer
// and the founder's go — the flag is the whole gate.
function companyOwnershipBlocks(input: ReportInput): ReportBlock[] {
  const company = areaSections(input)?.companyOwnership;
  if (!company) return [];
  const blocks: ReportBlock[] = [{ type: "sub", text: "Company ownership" }];
  if (company.line) blocks.push({ type: "line", text: sentenceLine(company.line) });
  for (const title of company.ownTitles) blocks.push(...companyTitleBlocks(title));
  if (company.buildingLine) {
    blocks.push({ type: "line", text: sentenceLine(company.buildingLine) });
    for (const title of company.buildingTitles) blocks.push(...companyTitleBlocks(title));
  }
  if (company.attributionLine) blocks.push({ type: "note", text: company.attributionLine });
  blocks.push({ type: "note", text: company.explainer });
  return blocks;
}

// One title of the company block: the proprietor as
// filed, the title number (the hand-off the explainer
// names — the register entry is reached by it), and the
// Companies House snapshot as published where one is
// held; where the register records no company number, or
// no snapshot is held under it, the title's own named
// line stands instead of the missing half.
function companyTitleBlocks(title: CompanyTitleServed): ReportBlock[] {
  const items: ReportRichLine[] = [
    [boldSeg("Proprietor:"), seg(` ${title.proprietorName}, as filed on the register.`)],
    [boldSeg("Title number:"), seg(` ${title.titleNumber} (${title.tenure}).`)],
  ];
  if (title.companyNumber)
    items.push([boldSeg("Company number:"), seg(` ${title.companyNumber}.`)]);
  const snapshot = title.snapshot;
  if (snapshot) {
    items.push([boldSeg("Company name (Companies House):"), seg(` ${snapshot.companyName}.`)]);
    if (snapshot.status)
      items.push([
        boldSeg("Status:"),
        seg(` ${snapshot.status}, as published by Companies House.`),
      ]);
    if (snapshot.incorporationDate)
      items.push([
        boldSeg("Incorporated:"),
        seg(` ${formatFiledDate(snapshot.incorporationDate)}.`),
      ]);
    if (snapshot.sicCodes.length > 0)
      items.push([boldSeg("SIC codes:"), seg(` ${snapshot.sicCodes.join("; ")}.`)]);
  }
  const blocks: ReportBlock[] = [{ type: "richList", items }];
  if (title.snapshotLine) blocks.push({ type: "line", text: sentenceLine(title.snapshotLine) });
  if (snapshot?.sicCodesLine)
    blocks.push({ type: "note", text: sentenceLine(snapshot.sicCodesLine) });
  if (snapshot?.sourceLine) blocks.push({ type: "note", text: snapshot.sourceLine });
  return blocks;
}

function section2(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const { sold } = input;
  if (sold.kind !== "sold-prices" || "soldPrices" in sold) {
    blocks.push({ type: "line", text: sold.soldPrices.reason });
    return section(2, "Sold prices nearby", blocks);
  }
  blocks.push({
    type: "intro",
    text: `Recorded sales in this home's postcode, ${sold.postcode} — category A sales in HM Land Registry Price Paid Data. The median below is the postcode median.`,
  });
  const median = sold.median;
  if (median.state === "served" && median.value !== null) {
    const tiles: { label: string; value: string; sub: string; smallValue?: boolean }[] = [
      {
        label: "Postcode median",
        value: formatPounds(median.value),
        sub: `Category A median for ${sold.postcode}`,
      },
      {
        label: "Sales counted",
        value: String(median.counted),
        sub: "Counted sales behind the median",
      },
    ];
    if (median.spanFrom && median.spanTo) {
      tiles.push({
        label: "Span of sales",
        value: `${median.spanFrom.slice(0, 4)} – ${median.spanTo.slice(0, 4)}`,
        sub: `${formatShortFiledDate(median.spanFrom)} to ${formatShortFiledDate(median.spanTo)}`,
        // The sample sets this tile's long value at the
        // reduced size (BUG-054's micro-difference).
        smallValue: true,
      });
    }
    if (sold.rung === 1 && sold.ownHistory.length > 0) {
      const last = sold.ownHistory[0];
      tiles.push({
        label: "This home",
        value: formatPounds(last.price),
        sub: `${formatShortFiledDate(last.date)} · HM Land Registry`,
      });
    }
    blocks.push({ type: "tiles", tiles });
  } else if (median.line) {
    blocks.push({ type: "line", text: median.line });
  }
  if (median.state === "served" && median.value !== null) {
    // The dot plot stands with the median it pictures:
    // every counted sale, the median line, and at rung 1
    // the home's own last sale. No median, no plot — the
    // too-few line above stands alone (founder ruling).
    const plot = buildDotPlot({
      postcode: sold.postcode,
      countedSales: sold.countedSales,
      medianValue: median.value,
      counted: median.counted,
      spanFrom: median.spanFrom,
      spanTo: median.spanTo,
      homePrice: sold.rung === 1 && sold.ownHistory.length > 0 ? sold.ownHistory[0].price : null,
    });
    if (plot) {
      // The plot's own median line carries the amended
      // short form (BUG-067 / BUG-104) — the brain's
      // long definition no longer stands beside it.
      blocks.push({ type: "dotPlot", plot });
    } else {
      blocks.push({ type: "note", text: median.explainer });
    }
  } else {
    blocks.push({ type: "note", text: median.explainer });
  }
  if (sold.recentSales.length > 0) {
    blocks.push({ type: "sub", text: sold.recentLabel });
    blocks.push({
      type: "table",
      head: ["Address", "Sale date", "Sale price", "Type", "Tenure", "New build"],
      rows: sold.recentSales.map((sale) => [sale.address, ...saleRow(sale)]),
      align: ["left", "left", "right", "left", "left", "left"],
    });
  }
  if (sold.stateLine) blocks.push({ type: "boldLine", text: sold.stateLine });
  return section(2, "Sold prices nearby", blocks);
}

// ------------------------------------------------------------------
// Section 3 — Schools & nurseries
// ------------------------------------------------------------------

function shareText(fact: { value: number | null; low: boolean }): string | null {
  if (fact.low) return "under 0.5%";
  if (fact.value === null) return null;
  return `${fact.value}%`;
}

// A school's destinations facts in the second-pass form
// (BUG-070): the facts print as bullets under the
// school's row, and the one explanation-grade line —
// what "sustained" means — takes the small-print
// treatment under them.
function destinationsFacts(place: NearbyPlace): { bullets: string[]; notes: string[] } {
  const bullets: string[] = [];
  const notes: string[] = [];
  const stages = [
    { label: "KS4", stage: place.destinations?.ks4 },
    { label: "KS5", stage: place.destinations?.ks5 ?? null },
  ];
  for (const { label, stage } of stages) {
    if (!stage) continue;
    if (stage.state !== "served") {
      bullets.push(stage.line);
      continue;
    }
    bullets.push(stage.cohortLine);
    const shares: string[] = [];
    const overall = shareText(stage.overall);
    if (overall) shares.push(`stayed in education, employment or training: ${overall}`);
    const education = shareText(stage.education);
    if (education) shares.push(`education: ${education}`);
    if (stage.higherEducation) {
      const he = shareText(stage.higherEducation);
      if (he) shares.push(`higher education: ${he}`);
    }
    const apprenticeships = shareText(stage.apprenticeships);
    if (apprenticeships) shares.push(`apprenticeships: ${apprenticeships}`);
    const employment = shareText(stage.employment);
    if (employment) shares.push(`employment: ${employment}`);
    if (shares.length > 0) bullets.push(`${label} destinations — ${shares.join("; ")}.`);
    // BUG-344(a): the D65 field set carries the sustained
    // line on both stages, so a school serving KS4 and KS5
    // pushed it twice and it printed twice. The line is
    // one explanation for the school, so it stands once,
    // in stage order — the data model keeps the line on
    // both stages, untouched.
    if (!notes.includes(stage.sustainedLine)) notes.push(stage.sustainedLine);
  }
  return { bullets, notes };
}

function schoolGroup(
  blocks: ReportBlock[],
  heading: string,
  answer: CategoryAnswer | null,
  facts?: (place: NearbyPlace) => { bullets: string[]; notes: string[] },
  decorate?: (row: ReportRow, place: NearbyPlace) => ReportRow,
  // The distance family the rows colour by (founder
  // ruling, 13 Dec 2026): primary, sixth forms and
  // nurseries colour on the "school" lines (1/2 miles);
  // secondary rows colour on the "school-secondary"
  // lines (2/3 miles) — the same lines the split
  // Schools pills colour by.
  family: DistanceFamily = "school",
) {
  blocks.push({ type: "sub", text: heading });
  if (!answer) return;
  if (answer.places.length > 0) {
    // School rows take the results page's distance
    // bands for the group's family (item 8).
    let rows = placeRows(answer, undefined, family);
    if (facts) rows = rows.map((row, index) => ({ ...row, ...facts(answer.places[index]) }));
    if (decorate) rows = rows.map((row, index) => decorate(row, answer.places[index]));
    blocks.push({ type: "rows", rows });
  }
  const state = stateLine(answer);
  if (state) blocks.push(state);
}

// A counted heading states the number actually served
// (BUG-070's general amendment): the depth the bundle
// was built at is not a promise — where fewer schools
// serve, the heading counts what stands, and where none
// serve it promises no count at all.
function schoolHeading(label: string, answer: CategoryAnswer | null): string {
  return answer && answer.places.length > 0 ? `${label} — nearest ${answer.places.length}` : label;
}

function section3(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const { nearby } = input;
  const secondaryFacts = (place: NearbyPlace): { bullets: string[]; notes: string[] } => {
    const facts = destinationsFacts(place);
    if (place.sixthForm === true) facts.bullets.unshift("This school has a sixth form.");
    if (place.sixthForm === false) facts.bullets.unshift("This school has no sixth form.");
    return facts;
  };
  // The report's school lists name five at full depth
  // (BUG-044): the headings carry the number actually
  // served (BUG-070) — the report's nearby bundle is
  // built at that depth by the serve layer (checkReport),
  // and where fewer schools stand, the heading counts
  // what stands.
  schoolGroup(
    blocks,
    schoolHeading("Primary schools", category(nearby, "schools-primary")),
    category(nearby, "schools-primary"),
  );
  const secondary = category(nearby, "schools-secondary");
  schoolGroup(
    blocks,
    schoolHeading("Secondary schools", secondary),
    secondary,
    secondaryFacts,
    // A selective school's row carries the highlighted
    // "Grammar school" label, and keeps the entry-by-test
    // fact as a bullet of its own under the row (item 7 —
    // the fact is the DfE admissions-policy field, already
    // served on the place).
    (row, place) =>
      place.selective === true
        ? {
            ...row,
            tag: "Grammar school",
            tagStar: true,
            bullets: ["Entry by test.", ...(row.bullets ?? [])],
          }
        : row,
    "school-secondary",
  );
  // The nearest selective school as a full entry
  // (BUG-070): where it stands beyond the listed schools
  // it draws its own entry — name, distance pill, the
  // Grammar label and the entry-by-test fact — from the
  // facts the bundle serves for it (name and distance;
  // the bundle serves no destinations or sixth-form
  // facts for a beyond-radius selective, so the entry
  // carries none). Where it is already among the listed
  // schools, its own row above carries the same facts
  // and no second entry stands.
  // BUG-108: every selective secondary within the
  // grammar search that is not already a listed row
  // stands as its own entry, nearest first.
  const selectiveSchools =
    secondary?.selectiveSchools ??
    (secondary?.nearestSelective ? [secondary.nearestSelective] : []);
  const unlistedSelective = selectiveSchools.filter(
    (school) => !secondary?.places.some((place) => place.name === school.name),
  );
  if (unlistedSelective.length > 0) {
    blocks.push({ type: "sub", text: "Selective schools" });
    // BUG-140 (founder ruling 22 Nov 2026): the list
    // shows the nearest five — in London the full
    // 10-mile set runs to eight and more and crowds
    // the section — and where it is cut, a count line
    // after the rows states the true total within the
    // grammar search, so the cap never reads as the
    // whole picture. At five or fewer the list simply
    // shows them all and no count line stands.
    blocks.push({
      type: "rows",
      rows: unlistedSelective.slice(0, SELECTIVE_LIST_SIZE).map((selective) => ({
        name: selective.name,
        detail: null,
        tag: "Grammar school",
        tagStar: true,
        dist: `${formatMiles(selective.miles)} mi`,
        distBand: distanceBand("school-secondary", selective.miles),
        extra: [],
        bullets: ["Entry by test."],
      })),
    });
    if (unlistedSelective.length > SELECTIVE_LIST_SIZE) {
      blocks.push({
        type: "line",
        text: `There are ${count(selectiveSchools.length)} selective schools within ${SELECTIVE_SEARCH_MILES} miles of ${input.resolution.rung === 1 ? "this home" : "this postcode"} — the ${SELECTIVE_LIST_SIZE} nearest of those not already listed above are shown.`,
      });
    }
  }
  // The catchment honesty block no longer stands here
  // (BUG-050(ii)): the sample carries the school-places
  // disclaimer in Section 10, not mid-section, so the
  // block's content — no catchment boundaries are held,
  // and the answer lives with the council and the school
  // — is folded into Section 10's School places disclaimer
  // there, with its GOV.UK admissions link beside it. The
  // free results page keeps its own block, untouched.
  schoolGroup(blocks, "Sixth forms and colleges", category(nearby, "sixth-forms"));
  schoolGroup(blocks, "Nurseries", category(nearby, "nurseries"));
  return section(3, "Schools & nurseries", blocks);
}

// ------------------------------------------------------------------
// Section 4 — Health, air & crime
// ------------------------------------------------------------------

const CQC_CATEGORIES: ReadonlySet<NearbyCategory> = new Set(["gp", "ae", "maternity"]);

function healthExtra(key: NearbyCategory): (place: NearbyPlace) => string[] {
  return (place) => {
    if (!CQC_CATEGORIES.has(key) || !place.cqcRating) return [];
    // The date is CQC's publication date for the rating,
    // as filed — never worded as an inspection date
    // (M8.1 scope (i), M6.25).
    const published = place.cqcRating.date
      ? ` (rating published ${formatFiledDate(place.cqcRating.date)})`
      : "";
    return [`Rated ${place.cqcRating.rating} overall by the Care Quality Commission${published}.`];
  };
}

// The crime month chart: the served monthly counts in
// window order, on a nice-step axis computed from the
// data (the sample's axis is drawn for a highest month
// of 47; Exeter's window runs to the high hundreds, so
// the step adapts — 1/2/5 × 10^n, the first step-multiple
// at or above the highest month as the top gridline).
// The caption restates the window and the reconciliation
// only — it never names a highest or lowest month (the
// Master dropped the authority's naming; D24 serves the
// counts as dated facts, with no computed emphasis).
function buildMonthChart(served: ServedCrime): ReportMonthChartModel {
  const months = served.months;
  const maxCount = Math.max(0, ...months.map((m) => m.count));
  const step = maxCount === 0 ? 10 : niceStep(maxCount / 5);
  const axisTop = maxCount === 0 ? 10 : Math.ceil(maxCount / step) * step;
  const scale = 200 / axisTop;
  const gridlines: ReportMonthChartModel["gridlines"] = [];
  for (let value = 0; value <= axisTop; value += step) {
    gridlines.push({
      y: round1(232 - value * scale),
      label: count(value),
      baseline: value === 0,
    });
  }
  const bars = months.map((m, index) => {
    const height = round1(m.count * scale);
    const y = round1(232 - height);
    return {
      x: 58 + index * 58,
      y,
      height,
      cx: 58 + index * 58 + 19,
      value: count(m.count),
      valueY: round1(y - 8),
      month: monthName(m.month).slice(0, 3),
    };
  });
  const fromName = monthName(served.windowFrom);
  const toName = monthName(served.windowTo);
  const fromYear = monthYear(served.windowFrom);
  const toYear = monthYear(served.windowTo);
  const windowText =
    fromYear !== "" && toYear !== "" && fromYear !== toYear
      ? `Months run ${fromName} to December ${fromYear}, then January to ${toName} ${toYear}.`
      : `Months run ${fromName} to ${toName} ${toYear}.`;
  const caption = `${windowText} The ${months.length === 12 ? "twelve " : ""}bars add up to the ${count(served.total)} total.`;
  const ariaLabel = `Bar chart of recorded incidents by month, ${monthLabel(served.windowFrom)} to ${monthLabel(served.windowTo)}: ${months.map((m) => `${monthName(m.month)} ${count(m.count)}`).join(", ")}. Total ${count(served.total)}.`;
  return {
    title: `Incidents by month — ${monthLabel(served.windowFrom)} to ${monthLabel(served.windowTo)}`,
    height: 262,
    gridlines,
    bars,
    caption,
    ariaLabel,
  };
}

// The crime category chart: ALL 14 published categories
// as individual rows, zero-filled where the window
// recorded none (founder ruling, 20 Nov 2026 — a missing
// row would invite "was it even checked?"; D24 serves
// zero counts as recorded zeroes). The canonical list is
// CRIME_CATEGORY_SLUGS in lib/district.ts — the 14
// published Police.uk slugs; the label table's fifteenth
// key, "unknown", is the loader's no-category bucket,
// not one of the 14, and serves only where the brain
// served it with a count, never zero-filled. Rows keep
// the brain's own order (count descending, slug order on
// ties) over the filled union, so the zero rows fall
// last in slug order and the bars still sum to the
// section's headline total. Labels are the publisher's
// names via crimeCategoryLabel — the Master's "&" forms
// are the sample's shorthand, not the product's words.
function buildCategoryBars(served: ServedCrime): ReportBlock {
  const bySlug = new Map(served.categories.map((c) => [c.slug, c.count]));
  const slugs = new Set<string>([...CRIME_CATEGORY_SLUGS, ...bySlug.keys()]);
  const filled = [...slugs]
    .map((slug) => ({ slug, value: bySlug.get(slug) ?? 0 }))
    .sort((a, b) => b.value - a.value || a.slug.localeCompare(b.slug));
  const largest = filled[0]?.value ?? 0;
  return barsBlock(
    `Incidents by category — 12 months to ${monthLabel(served.windowTo)} · all 14 categories`,
    filled.map((row) => ({
      label: crimeCategoryLabel(row.slug),
      widthPct: largest > 0 ? (row.value / largest) * 100 : 0,
      value: count(row.value),
    })),
    `All 14 Police.uk categories are shown in full. The categories above add up to the ${count(served.total)} total. ${served.basis}`,
  );
}

// The noise yardsticks (BUG-076, the founder's ruled
// option C; BUG-399, founder ruling 27 Nov 2026, ruling
// change 28 Nov 2026): the table is two-colour. Green is
// the lowest published band — "Below 55 dB" by day,
// "Below 50 dB" by night, the levels the published bands
// themselves are cut at — the quietest band Defra
// publishes for the source. Orange is removed. Red is
// any band entirely at or above its World Health
// Organization 2018 environmental noise guideline for
// the band's own source (road 53 by day / 45 by night,
// rail 54 / 44, aircraft 45 / 40). The collapse is
// clean: with Defra's published bands the only band that
// ever spanned a WHO guideline was the lowest band, so
// green-lowest plus red-rest leaves nothing for orange
// to cover. An absence cell ("No modelled … noise") is a
// filed state, not a level: it stays plain, with no
// colour and no position words. The rule is explained on
// the noise How-we-check page, which Section 10 links.
// BUG-112's context, given once for the whole noise
// table: Defra publishes strategic noise in bands only —
// no exact decibel figure exists in the source, and none
// is ever invented here.
export const NOISE_BAND_CONTEXT_LINE =
  "Defra models noise in bands, so each band above is the modelled range for this postcode point — the source publishes bands only, never an exact decibel figure.";

const NOISE_WHO_GUIDELINES: Record<string, { day: number; night: number }> = {
  road: { day: 53, night: 45 },
  rail: { day: 54, night: 44 },
  airport: { day: 45, night: 40 },
};

// A filed band's span, from the publisher's own band
// text: "Below 55 dB" runs up to 55; "55–59 dB" runs 55
// up to 60; "70 dB or more" runs from 70 without end.
// Null where the text is not a band (the absence form).
function noiseBandSpan(text: string): { lo: number; hi: number } | null {
  const below = /^Below (\d+) dB$/.exec(text);
  if (below) return { lo: 0, hi: Number(below[1]) };
  const range = /^(\d+)–(\d+) dB$/.exec(text);
  if (range) return { lo: Number(range[1]), hi: Number(range[2]) + 1 };
  const orMore = /^(\d+) dB or more$/.exec(text);
  if (orMore) return { lo: Number(orMore[1]), hi: Number.POSITIVE_INFINITY };
  return null;
}

function noisePosition(
  span: { lo: number; hi: number },
  sourceKind: string,
  when: "day" | "night",
): { tone: "green" | "red"; words: string } {
  // BUG-399 (founder ruling, 27 Nov 2026; ruling change,
  // 28 Nov 2026): the table is two-colour — green is the
  // lowest published band, orange is removed. A below-band
  // (span.lo === 0: "Below 55 dB" by day, "Below 50 dB" by
  // night) is green: it is the quietest band Defra
  // publishes for the source, and its small print says so.
  // Every other band is red, with the small print giving
  // its position against its WHO guideline (road 53 by day
  // / 45 by night, rail 54 / 44, aircraft 45 / 40). The
  // collapse is clean: with Defra's published bands the
  // only band that ever spanned a WHO guideline was the
  // lowest band, so green-lowest plus red-rest leaves
  // nothing for orange to cover. The tone reads from the
  // same position as the words, so the two can never
  // disagree — a green cell can no longer carry "spanning"
  // words. BUG-112's note still stands otherwise: the
  // small print gives the position against the WHO
  // guideline only for red bands, and the
  // bands-are-modelled context stands once in the table's
  // caption.
  if (span.lo === 0) {
    return {
      tone: "green",
      words: sentence("the quietest band Defra publishes for this source"),
    };
  }
  const who = NOISE_WHO_GUIDELINES[sourceKind]?.[when];
  if (who === undefined) {
    // No WHO guideline for this source: no WHO verdict is
    // possible, so the cell takes the red tone with no
    // position words rather than inventing one.
    return { tone: "red", words: "" };
  }
  return { tone: "red", words: sentence(`at or above the WHO guideline of ${who} dB`) };
}

// The regulated industrial sites (BUG-081): the block
// stands in Section 4 with the air content — it is an
// air story, not a what's-nearby list — and serves every
// regulated site within five miles. Its distance colours
// run INVERTED (a near site is the concern): red within
// a mile, orange within three, green beyond. The
// reported-release line is recomposed in plain words
// from the served substance names, and the block's
// served explainer lines collapse to one short line;
// the workings stand on the air-quality How-we-check
// page, which Section 10 links.
function industrialSitesBlocks(input: ReportInput): ReportBlock[] {
  const { nearby } = input;
  if (nearby.kind !== "distances" || !nearby.industrialSites) return [];
  const sites = nearby.industrialSites;
  const blocks: ReportBlock[] = [{ type: "sub", text: "Industrial sites" }];
  if (sites.state === "served") {
    blocks.push({
      type: "rows",
      rows: sites.sites.map((site) => ({
        name: site.operator,
        detail: [site.siteAddress, site.activityDescription].filter(Boolean).join(" · ") || null,
        tag: null,
        dist: `${formatMiles(site.miles)} mi`,
        distBand: distanceBand("concern", site.miles),
        extra: [
          ...(site.belowThreshold.length > 0 && sites.dataYear !== null
            ? [
                `This site reported releasing ${site.belowThreshold.join("; ")} in ${sites.dataYear}, in amounts recorded as below the reporting threshold.`,
              ]
            : []),
          ...(site.noAirReturnsLine ? [site.noAirReturnsLine] : []),
        ],
      })),
    });
  } else if (sites.line) {
    blocks.push({
      type: sites.state === "none-within-5-miles" ? "boldLine" : "line",
      text: sites.line,
    });
  }
  if (sites.dataYear !== null) {
    blocks.push({
      type: "note",
      text: `Every figure is the quantity the operator reported to the Environment Agency for ${sites.dataYear}. A substance reported below its reporting threshold was still released: below the threshold is not a measurement of zero.`,
    });
  } else if (sites.basisLine) {
    blocks.push({ type: "note", text: sites.basisLine });
  }
  return blocks;
}

function section4(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const { nearby, crime } = input;
  const sections = areaSections(input);

  // Health, in the sample's form (BUG-048): ONE
  // subsection of labelled rows — the row's name carries
  // the service ("GP — …", "Hospital with A&E — …"), each
  // with its detail sentence and its distance pill. A
  // service whose nearest stands beyond the radius still
  // draws its row, for that nearest, with the absence
  // stated in the row's detail (the sample's A&E row);
  // a service with nothing to name keeps its composed
  // state line.
  const healthServices: { key: NearbyCategory; prefix: string; absenceNoun: string }[] = [
    { key: "gp", prefix: "GP", absenceNoun: "GP surgery" },
    { key: "dentist", prefix: "NHS dentist", absenceNoun: "NHS dentist" },
    { key: "pharmacy", prefix: "Pharmacy", absenceNoun: "pharmacy" },
    { key: "ae", prefix: "Hospital with A&E", absenceNoun: "A&E" },
    { key: "maternity", prefix: "Maternity unit", absenceNoun: "maternity unit" },
  ];
  blocks.push({ type: "sub", text: "Health" });
  for (const service of healthServices) {
    const answer = category(nearby, service.key);
    if (!answer) continue;
    // The distance chip's band family (item 8): A&E rows
    // take the results page's hospital bands (5/10 miles),
    // the rest the everyday bands. Maternity takes the
    // hospital bands too (BUG-071): a maternity unit is a
    // hospital service, and its chip now colours on the
    // same reach as A&E's.
    const family = service.key === "ae" || service.key === "maternity" ? "hospital" : "everyday";
    if (answer.places.length > 0) {
      const rows = placeRows(answer, healthExtra(service.key), family).map((row) => ({
        ...row,
        name: `${service.prefix} — ${row.name}`,
      }));
      blocks.push({ type: "rows", rows });
    } else if (answer.state === "none-within" && answer.beyondNearest) {
      const beyond = answer.beyondNearest;
      blocks.push({
        type: "rows",
        rows: [
          {
            name: `${service.prefix} — ${beyond.name}`,
            detail: `There is no ${service.absenceNoun} within 2 miles of this home; ${beyond.name} is the nearest, at ${formatMiles(beyond.miles)} miles.`,
            tag: null,
            dist: `${formatMiles(beyond.miles)} mi`,
            distBand: distanceBand(family, beyond.miles),
            extra: [],
          },
        ],
      });
    } else {
      const state = stateLine(answer);
      if (state) blocks.push(state);
    }
  }

  if (sections) {
    const air = sections.air;
    // The sample's air form (BUG-048), as the print-check
    // batch settles it (items 2 and 6) and the second
    // pass amends it (BUG-072/073/074): the sub names the
    // source and the modelled year; the table carries the
    // yardsticks as its own columns — the modelled level
    // against the UK legal limit and the WHO 2021
    // guideline (D50's figures, in the sample's shape) —
    // and each pollutant's position against those
    // yardsticks prints INSIDE the table, as a second line
    // under its own modelled level, never as a free note
    // under the whole table. The modelled-level cell is
    // coloured on the UK legal limit alone, on the
    // founder's UK-limit-only rule (25 Nov 2026): green
    // under half the limit, orange at half the limit or
    // more within it, red over it; the WHO guideline
    // colours nothing — its position is the words in the
    // cell, and its values stand in the table as
    // information, with the reference-only line under
    // the table. The long explainers — the yardstick
    // sentences, the zone-compliance basis, the AQMA
    // basis — no longer stand in the report at all: they
    // live on the air-quality How-we-check page, which
    // Section 10 links (item 20's rule: minimum
    // explanation here, the fuller explanation behind
    // the link). Where a filing predates the yardsticks,
    // the table keeps its two-column served form.
    blocks.push({
      type: "sub",
      text: air.year !== null ? `Air — Defra modelled, ${air.year}` : "Air quality",
    });
    if (air.line) blocks.push({ type: "line", text: air.line });
    if (air.state === "served" && air.year !== null) {
      if (air.yardsticks) {
        const pollutantNames: Record<string, string> = {
          NO2: "Nitrogen dioxide (NO₂)",
          "PM2.5": "Fine particles (PM2.5)",
          PM10: "Coarse particles (PM10)",
        };
        blocks.push({
          type: "table",
          head: [
            "Pollutant",
            "Modelled level",
            "UK legal limit (annual)",
            "WHO 2021 guideline (annual)",
          ],
          rows: air.yardsticks.pollutants.map((pollutant) => [
            pollutantNames[pollutant.pollutant.toUpperCase()] ?? pollutant.pollutant,
            `${pollutant.value.toFixed(1)} ${air.unit}`,
            `${pollutant.ukLimit} ${air.unit}`,
            `${pollutant.whoGuideline} ${air.unit}`,
          ]),
          // No caption (BUG-072): the explainer the table
          // carried restated the served line above it —
          // the modelled year survives in the sub-heading.
          // The level cell's colour (BUG-073, UK-limit-
          // only rule, founder ruling 25 Nov 2026): green
          // where the level is under half the UK legal
          // limit, orange where it is at half the limit
          // or more within it, red where it is over it —
          // a figure exactly at the limit has not exceeded
          // it, so it reads orange; the WHO position stays
          // words-only, in the cell's second line. The
          // colour is computed on the level as filed,
          // unrounded (BUG-074); the printed figure is
          // that level at one decimal.
          cellTones: air.yardsticks.pollutants.map((pollutant) => [
            null,
            pollutant.value > pollutant.ukLimit
              ? ("red" as const)
              : pollutant.value >= pollutant.ukLimit / 2
                ? ("orange" as const)
                : ("green" as const),
            null,
            null,
          ]),
          cellSubs: air.yardsticks.pollutants.map((pollutant) => [
            null,
            pollutant.summaryLine ? sentence(pollutant.summaryLine) : null,
            null,
            null,
          ]),
          align: ["left", "right", "right", "right"],
        });
        // The WHO guidelines as information only (founder
        // ruling, 25 Nov 2026): the values stand in the
        // table's own column above; this line says what
        // they are for — reference only, never a colour.
        blocks.push({
          type: "line",
          text: "The World Health Organization suggests lower levels — NO2 10, PM2.5 5, PM10 15 — shown for reference only.",
        });
      } else {
        const rows: string[][] = [
          ["Nitrogen dioxide (NO₂)", air.no2 !== null ? `${air.no2} ${air.unit}` : "—"],
          ["Fine particles (PM2.5)", air.pm25 !== null ? `${air.pm25} ${air.unit}` : "—"],
          ["Coarse particles (PM10)", air.pm10 !== null ? `${air.pm10} ${air.unit}` : "—"],
        ];
        blocks.push({
          type: "table",
          head: ["Pollutant", `Modelled annual mean, ${air.year}`],
          rows,
          caption: air.explainer,
          align: ["left", "right"],
        });
      }
    }
    // The AQMA answer as the sample draws it: a row —
    // name, detail sentence, distance pill where a
    // nearest serves — not a subsection of its own. Its
    // basis note no longer stands here (item 6): what an
    // AQMA is, and how one is declared, is explained on
    // the air-quality How-we-check page.
    if (air.aqma.state === "inside" || air.aqma.state === "nearest") {
      blocks.push({
        type: "rows",
        rows: [
          {
            name: "Air quality management area",
            detail: air.aqma.line,
            tag: null,
            dist: air.aqma.miles !== null ? `${formatMiles(air.aqma.miles)} mi` : null,
            distBand:
              air.aqma.miles !== null ? distanceBand("everyday", air.aqma.miles) : undefined,
            extra: [],
          },
        ],
      });
    } else {
      // The AQMA absence prints as a plain line, not a
      // bold finding (BUG-075): it is the absence of a
      // designation, stated plainly like the block's
      // other state lines.
      blocks.push({
        type: "line",
        text: sentenceLine(air.aqma.line),
      });
    }

    // Noise, as served: the publisher's band text
    // verbatim, day and night (scope (h)). The row labels
    // are the brain's lowercase kind words ("road noise");
    // a table's row label is a standalone line, so it is
    // capitalised here at the composition layer (item 4).
    const noise = sections.noise;
    blocks.push({ type: "sub", text: "Noise" });
    if (noise.line) {
      blocks.push({
        type: noise.state === "served" ? "line" : "line",
        text: noise.line,
      });
    }
    if (noise.state === "served" && noise.bands.length > 0) {
      const positions = noise.bands.map((band) => {
        const daySpan = band.dayBand ? noiseBandSpan(band.dayBand) : null;
        const nightSpan = band.nightBand ? noiseBandSpan(band.nightBand) : null;
        return {
          day: daySpan ? noisePosition(daySpan, band.sourceKind, "day") : null,
          night: nightSpan ? noisePosition(nightSpan, band.sourceKind, "night") : null,
        };
      });
      blocks.push({
        type: "table",
        head: ["Source", "Day", "Night"],
        rows: noise.bands.map((band) => [
          sentence(band.label),
          band.dayBand ?? "—",
          band.nightBand ?? "—",
        ]),
        caption: NOISE_BAND_CONTEXT_LINE,
        cellTones: positions.map((position) => [
          null,
          position.day?.tone ?? null,
          position.night?.tone ?? null,
        ]),
        cellSubs: positions.map((position) => [
          null,
          position.day?.words ?? null,
          position.night?.words ?? null,
        ]),
        align: ["left", "left", "left"],
      });
    }
  }

  // The industrial sites stand with the air content
  // (BUG-081), after the noise table and before crime.
  blocks.push(...industrialSitesBlocks(input));

  // Clean air zones & driving charges stand with the
  // air content (BUG-118, founder ruling 22 Nov 2026):
  // the block moved here from Section 6 — it is a
  // driving-charge fact about the area's air, and its
  // explanation lives on the air-quality How-we-check
  // page, which this section's link line names. No
  // charge amount is ever printed, except the Oxford
  // Zero Emission Zone's own bands (£0/£2/£4/£10 by
  // vehicle type, 7am–7pm) — founder-approved 9 Dec 2026;
  // the bands are served copy, never filed (D50).
  if (sections) {
    const zones = sections.chargingZones;
    blocks.push({ type: "sub", text: "Clean air zones & driving charges" });
    if (zones.scheme) {
      // BUG-142 (founder ruling 22 Nov 2026): inside a
      // zone, the block's statement lines — the inside
      // statement, the scheme's own lines and the
      // charges-began line, in their standing order —
      // print as one bulleted list, not a stack of
      // paragraphs. The checker link keeps its own line
      // below the list, and the basis note stays small
      // print. Outside or not covered, the state line
      // stands alone as prose, as every absence state
      // in the report does.
      const statements = [
        zones.line,
        zones.scheme.carsLine,
        zones.scheme.classLine,
        zones.scheme.dateLine,
      ].filter((line): line is string => typeof line === "string" && line !== "");
      if (statements.length > 0) blocks.push({ type: "list", items: statements });
      blocks.push({
        type: "lineLink",
        text: "",
        label: zones.scheme.checkerLabel,
        href: zones.scheme.checkerUrl,
      });
    } else {
      blocks.push({ type: "line", text: zones.line });
    }
    if (zones.basisLine) blocks.push({ type: "note", text: zones.basisLine });
  }

  // Crime, in the sample's form (BUG-049), as the
  // second pass settles it (BUG-077/078): the sub names
  // the window; the bullets lead — the total composed
  // from the served figures in the sample's words, the
  // per-head rate as its own bold bullet, and the
  // standing street-anonymity sentence — then the rate's
  // short basis note and the England comparison on its
  // own labelled line, then the two charts (M8.2), then
  // the standing notes (the crime explainer, the stale
  // line where one serves, the short not-a-personal-risk
  // caution). The per-head method paragraph itself
  // stands on the crime How-we-check page. The brain's
  // own total/per-head/England lines feed the results
  // page and are not lifted here. The filed basis string
  // rides in the category chart's caption, where the
  // category table's caption carried it. A not-served
  // state stays a named line, chart-free.
  blocks.push({ type: "sub", text: "Crime — last 12 months" });
  if (crime.kind === "crime") {
    const served = crime.crime;
    if (served.state === "served") {
      const bullets: ReportRichLine[] = [
        [
          boldSeg(`${count(served.total)} incidents`),
          seg(
            ` recorded within 1 mile of ${input.resolution.rung === 1 ? "this home" : "this postcode"}, ${monthLabel(served.windowFrom)} to ${monthLabel(served.windowTo)} (Police.uk).`,
          ),
        ],
      ];
      if (served.perHead) {
        bullets.push([
          boldSeg(
            `${per1000Text(served.perHead.per1000)} recorded crimes for every 1,000 residents here.`,
          ),
        ]);
      }
      bullets.push([
        seg("Incidents are recorded against nearby streets, not against individual houses."),
      ]);
      blocks.push({ type: "richList", items: bullets });
      // The rate's own short basis (BUG-077): the
      // residents it is worked out from, in small
      // wordings attached to the rate — the full
      // workings (the areas counted whole, the areas
      // reaching beyond the circle) stand on the crime
      // How-we-check page, which Section 10 links.
      if (served.perHead) {
        blocks.push({
          type: "note",
          text: `The rate is worked out from the ${count(served.perHead.residents)} residents (Census 2021) of the small areas counted for this circle.`,
        });
      }
      // The England comparison on its own labelled line
      // (BUG-078), the relation stated in words — no
      // longer a tail clause inside the bold rate bullet.
      if (served.englandFigure) {
        const england = served.englandFigure;
        blocks.push({
          type: "richList",
          items: [
            [
              boldSeg("Across England:"),
              seg(
                ` ${per1000Text(england.englandPer1000)} recorded crimes for every 1,000 residents over the same 12 months${
                  england.multiple !== null
                    ? ` — this circle's figure is about ${england.multiple.toFixed(1)} times the England figure`
                    : ""
                }.`,
              ),
            ],
          ],
        });
      }
      blocks.push({ type: "monthChart", chart: buildMonthChart(served) });
      blocks.push(buildCategoryBars(served));
      blocks.push({ type: "note", text: served.explainer });
      if (served.staleLine) blocks.push({ type: "note", text: served.staleLine });
      // Only the short caution stays in the report
      // (BUG-078): the long per-head method paragraph
      // stands on the crime How-we-check page.
      blocks.push({
        type: "note",
        text: "A per-head figure counts recorded crimes against residents — it is not a measure of any one person's risk.",
      });
    } else {
      blocks.push({ type: "line", text: served.reason });
    }
  } else {
    blocks.push({ type: "line", text: crime.crime.reason });
  }

  // Benefits and charging zones no longer stand in this
  // section (print-check item 14): both are neighbourhood
  // facts, and they stand in Section 6, "The
  // neighbourhood", with the Census block. This section
  // is health, air, noise and crime only.

  return section(4, "Health, air & crime", blocks);
}

// ------------------------------------------------------------------
// Section 5 — What's nearby, its map, and the industrial
// sites block at its end
// ------------------------------------------------------------------

// The section's groupings are the sample's (BUG-064):
// Transport gathers the stations and the bus stops, Pets
// gathers the vets, the pet shops and the pet boarding,
// and Places of worship & libraries stands as one group.
// The sample's "Shops" group has no served category — its
// row in the sample is hand-written dummy colour, and no
// brain files a shops list — so no group stands for it;
// the categories themselves are unchanged, and the
// results page's own groupings are untouched.
const SECTION5_GROUPS: { heading: string; keys: NearbyCategory[] }[] = [
  { heading: "Supermarkets", keys: ["supermarket"] },
  { heading: "Parks", keys: ["parks"] },
  { heading: "Transport", keys: ["station", "bus-stop"] },
  { heading: "Food & drink", keys: ["food-and-drink"] },
  { heading: "Leisure", keys: ["leisure"] },
  { heading: "Places to visit", keys: ["places-to-visit"] },
  { heading: "Places of worship & libraries", keys: ["places-of-worship", "libraries"] },
  { heading: "Pets", keys: ["vets", "pet-shops", "pet-boarding"] },
];

// The Section 5 map's pin set (founder ruling, 16 Nov
// 2026): the home plus one pin per NAMED place in this
// section's own lists — the nearest three per category
// and the essential services' single nearest beyond
// 2 miles. The unnamed points inside the within-2-miles
// counts are never pinned, and no place from any other
// section is pinned (schools print in Section 3, which
// carries no map).
function buildSection5Map(input: ReportInput): ReportMapModel | null {
  const { nearby, resolution } = input;
  if (nearby.kind !== "distances") return null;
  if (resolution.rung !== 1 && resolution.rung !== 2) return null;
  const home = resolution.directory;
  const raw: { name: string; group: string; miles: number; latitude: number; longitude: number }[] =
    [];
  for (const group of SECTION5_GROUPS) {
    for (const key of group.keys) {
      const answer = category(nearby, key);
      if (!answer) continue;
      for (const place of answer.places) {
        // The diagram is the two-mile picture (BUG-080):
        // a listed place beyond the frame does not pin —
        // the pet categories' two-nearest serving
        // (BUG-079) lists places however far they stand,
        // and a pin tens of miles out would crush the
        // rings and every local pin into the centre. A
        // category's single beyond-nearest (the essential
        // services) still pins, as it always has.
        if (place.miles > 2) continue;
        raw.push({
          name: place.name,
          group: group.heading,
          miles: place.miles,
          latitude: place.latitude,
          longitude: place.longitude,
        });
      }
      if (answer.beyondNearest) {
        raw.push({
          name: answer.beyondNearest.name,
          group: group.heading,
          miles: answer.beyondNearest.miles,
          latitude: answer.beyondNearest.latitude,
          longitude: answer.beyondNearest.longitude,
        });
      }
    }
  }
  if (raw.length === 0) return null;
  // Mile space: offsets from the home, eastings scaled by
  // the cosine of the home's latitude.
  const milesPerDegLat = 69.0;
  const milesPerDegLon = 69.0 * Math.cos((home.latitude * Math.PI) / 180);
  const points = raw.map((pin) => ({
    ...pin,
    mx: (pin.longitude - home.longitude) * milesPerDegLon,
    my: -(pin.latitude - home.latitude) * milesPerDegLat,
  }));
  const extent =
    Math.max(2.2, ...points.map((p) => Math.max(Math.abs(p.mx), Math.abs(p.my)))) * 1.08;
  const width = 760;
  const height = 520;
  const scale = Math.min(width, height) / 2 / extent;
  const toX = (mx: number) => width / 2 + mx * scale;
  const toY = (my: number) => height / 2 + my * scale;
  const pins: ReportMapPin[] = points.map((pin, index) => {
    let x = round1(toX(pin.mx));
    let y = round1(toY(pin.my));
    // A pin whose centre lands within a pin-width of the
    // home marker is swallowed by it (BUG-060's
    // sub-defect: pin 1, the Co-op at 0.3 miles, vanished
    // under the home pin in the audited render). Nudge
    // such a pin radially outward to a full pin-width's
    // clearance, keeping its direction: the picture stays
    // honest about where the place lies, and every
    // numbered pin stays visible beside the home marker.
    const dx = x - width / 2;
    const dy = y - height / 2;
    const d = Math.hypot(dx, dy);
    if (d < 24) {
      const ux = d === 0 ? 1 : dx / d;
      const uy = d === 0 ? 0 : dy / d;
      x = round1(width / 2 + ux * 24);
      y = round1(height / 2 + uy * 24);
    }
    return {
      n: index + 1,
      name: pin.name,
      group: pin.group,
      miles: pin.miles,
      milesLabel: formatMiles(pin.miles),
      x,
      y,
    };
  });
  // BUG-237: separate the pins that land on top of each
  // other (a dense area's places share a few pixels) —
  // the relaxation above, over the pins' own positions
  // with the home marker as the fixed centre. Numbers,
  // names and distances are untouched; only the drawn
  // positions move, by the smallest push that clears
  // every disc.
  const decluttered = declutterMapPins(
    pins.map((pin) => ({ x: pin.x, y: pin.y })),
    { x: width / 2, y: height / 2 },
    width,
    height,
  );
  const placedPins: ReportMapPin[] = pins.map((pin, index) => ({
    ...pin,
    x: decluttered[index].x,
    y: decluttered[index].y,
  }));
  // The ground (item 19): the filed street lines for the
  // frame, projected into this map's mile space exactly as
  // the flood pictures project them — the home's own
  // street in the strong tint, the rest pale. The streets
  // ride with the flood bundle's maps sibling (the one
  // filed street set the check holds); where no flood
  // maps serve, or the frame holds no street lines, the
  // picture keeps its rings-only ground.
  const flood = floodServed(input);
  const streets: { d: string; home: boolean }[] = [];
  if (flood && flood.maps && flood.maps.streets.length > 0) {
    for (const street of flood.maps.streets) {
      const projected = street.points.map(([lon, lat]) => ({
        mx: (lon - home.longitude) * milesPerDegLon,
        my: -(lat - home.latitude) * milesPerDegLat,
      }));
      // A street wholly outside the drawn extent adds
      // nothing to the ground; keep the model lean.
      if (!projected.some((p) => Math.abs(p.mx) <= extent && Math.abs(p.my) <= extent)) continue;
      // The drawn points are thinned as they are filed
      // into the model (BUG-170): duplicates and exactly
      // collinear points draw nothing the picture can
      // show, so the polyline carries the visible points
      // only — the picture is identical. BUG-479: the
      // thinned line then simplifies at a sub-pixel
      // tolerance — the filed network's long near-straight
      // runs collapse to their ends, and the drawn line
      // moves by at most half a pixel.
      const drawn = simplifyProjectedPoints(
        thinProjectedPoints(projected.map((p) => ({ x: round1(toX(p.mx)), y: round1(toY(p.my)) }))),
      );
      streets.push({
        d: drawn.map((p) => `${p.x},${p.y}`).join(" "),
        home: flood.maps.homeStreet !== null && street === flood.maps.homeStreet,
      });
    }
  }
  const onStreets = streets.length > 0;
  return {
    homeX: toX(0),
    homeY: toY(0),
    homeLabel: resolution.rung === 1 ? resolution.address.label : home.postcode,
    rings: [
      { r: scale, label: "1 mile" },
      { r: scale * 2, label: "2 miles" },
    ],
    ...(onStreets ? { streets } : {}),
    pins: placedPins,
    caption: onStreets
      ? "The named places in this section, plotted over the street lines this check holds for the area — with rings at 1 and 2 miles. The picture is drawn from the filed street lines and the listed places; it is a diagram of the listed places, not a street map."
      : "The named places in this section, plotted from their filed positions — with rings at 1 and 2 miles. The picture is drawn from the data this check holds; it is a diagram of the listed places, not a street map.",
    ariaLabel: `Map of the ${placedPins.length} named places listed in this section, around ${resolution.rung === 1 ? resolution.address.label : home.postcode}, with rings at 1 and 2 miles`,
  };
}

// The Section 5 map's pin declutter (BUG-237, 24 Nov
// 2026): the frame is the two-mile picture (the rings
// at 1 and 2 miles are the design — BUG-080), so in a
// dense area the listed places land within a few pixels
// of each other and their 22px discs overlap — the
// Capital East sample carried 33 pins with eleven of
// them inside one 8×10px patch, and pins 27/31/33 were
// unreadable. The frame cannot zoom in (the rings
// would go with it), so the pins are separated instead:
// an iterative relaxation that pushes any two pin
// centres closer than a full pin-width (26px) apart
// along the line joining them, keeps every pin a
// pin-width from the home marker (the BUG-060 nudge's
// rule, applied here as a fixed repulsor so the
// relaxation cannot push a pin back under the home
// marker), and clamps every pin inside the frame. Pure
// and deterministic — pair order is fixed, and
// coincident pins spread on the golden angle by index,
// so the same bundle always draws the same picture.
// The picture stays honest about where each place
// lies: a nudge is a few pixels at the map's scale, the
// legend still names each pin with its true distance,
// and the caption already says the picture is a
// diagram of the listed places, not a street map.
export const MAP_PIN_MIN_SEPARATION_PX = 26;

export function declutterMapPins(
  pins: { x: number; y: number }[],
  home: { x: number; y: number },
  width: number,
  height: number,
): { x: number; y: number }[] {
  const min = MAP_PIN_MIN_SEPARATION_PX;
  const radius = 13;
  const placed = pins.map((pin) => ({ x: pin.x, y: pin.y }));
  const clamp = (point: { x: number; y: number }) => {
    point.x = Math.min(Math.max(point.x, radius), width - radius);
    point.y = Math.min(Math.max(point.y, radius), height - radius);
  };
  for (let pass = 0; pass < 100; pass++) {
    let moved = false;
    for (const point of placed) {
      const dx = point.x - home.x;
      const dy = point.y - home.y;
      const d = Math.hypot(dx, dy);
      if (d < min) {
        const ux = d === 0 ? 1 : dx / d;
        const uy = d === 0 ? 0 : dy / d;
        point.x = home.x + ux * min;
        point.y = home.y + uy * min;
        moved = true;
      }
    }
    for (let i = 0; i < placed.length; i++) {
      for (let j = i + 1; j < placed.length; j++) {
        const a = placed[i];
        const b = placed[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        if (d >= min) continue;
        let ux: number;
        let uy: number;
        if (d < 0.001) {
          const angle = j * 2.399963;
          ux = Math.cos(angle);
          uy = Math.sin(angle);
        } else {
          ux = dx / d;
          uy = dy / d;
        }
        const push = (min - d) / 2;
        a.x -= ux * push;
        a.y -= uy * push;
        b.x += ux * push;
        b.y += uy * push;
        moved = true;
      }
    }
    for (const point of placed) clamp(point);
    if (!moved) break;
  }
  return placed.map((point) => ({ x: round1(point.x), y: round1(point.y) }));
}

// The straight-line distance between two filed points,
// in miles, on the report's own mile-space projection —
// used only to recognise a pair of bus stops as the two
// sides of one stopping place.
function milesBetween(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const milesPerDegLat = 69.0;
  const milesPerDegLon = 69.0 * Math.cos((a.latitude * Math.PI) / 180);
  return Math.hypot(
    (b.longitude - a.longitude) * milesPerDegLon,
    (b.latitude - a.latitude) * milesPerDegLat,
  );
}

// The Transport group's rows (print-check items 12 and
// 13). Every entry carries its kind in words — "Rail
// station" or "Bus stop" — from the stop type the
// register files (the category the serve layer drew the
// place from). The register holds no indicator, bearing
// or direction for a bus stop, so a same-name pair cannot
// be told apart by direction; where two same-name stops
// stand within a few metres of each other — the pair on
// opposite sides of the road — they print as ONE entry
// saying both directions, at the nearer distance. The
// map's pins are untouched: both filed positions are
// real, and both stay plotted.
const BUS_STOP_PAIR_MILES = 0.05;

function transportRows(key: NearbyCategory, answer: CategoryAnswer): ReportRow[] {
  const kind = key === "station" ? "Rail station" : "Bus stop";
  const rows = placeRows(answer).map((row) => ({ ...row, tag: kind }));
  if (key !== "bus-stop") return rows;
  const merged: { row: ReportRow; place: NearbyPlace }[] = [];
  answer.places.forEach((place, index) => {
    const twin = merged.find(
      (entry) =>
        entry.place.name === place.name && milesBetween(entry.place, place) <= BUS_STOP_PAIR_MILES,
    );
    if (!twin) {
      merged.push({ row: rows[index], place });
      return;
    }
    // The pair stands as one entry: the nearer distance
    // (the bundle orders nearest first, so the standing
    // row already carries it), and a detail that says
    // both directions in plain words.
    const bothSides = "Stops on both sides of the road — one for each direction.";
    twin.row = {
      ...twin.row,
      detail: twin.row.detail ? `${twin.row.detail} ${bothSides}` : bothSides,
    };
  });
  return merged.map((entry) => entry.row);
}

// The Pets group's own sub-headings (BUG-079): each
// kind stands under its own name, with its two nearest
// (the brain serves the two nearest regardless of the
// list radius) — the three kinds no longer run together
// under the one group heading.
const PET_SUBHEADINGS: Partial<Record<NearbyCategory, string>> = {
  vets: "Vets",
  "pet-shops": "Pet shops",
  // BUG-149(3) (22 Nov 2026): the one settled label,
  // everywhere it composes — report, results heading
  // and results subheading alike.
  "pet-boarding": "Pet boarding (kennels & catteries)",
};

function section5(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const { nearby } = input;
  for (const group of SECTION5_GROUPS) {
    blocks.push({ type: "sub", text: group.heading });
    for (const key of group.keys) {
      const answer = category(nearby, key);
      if (!answer) continue;
      // BUG-250 (24 Nov 2026): the kind subheadings stood
      // as layer-2 "sub" directly under the "Pets" layer-2
      // heading, and the .rpt-sub + .rpt-sub rule (BUG-117)
      // pinched them to a 2px gap — PETS ran straight into
      // VETS. As layer-3 "sub3" each kind takes its own
      // 16px of air, like every other layer-3 heading.
      if (group.heading === "Pets")
        blocks.push({ type: "sub3", text: PET_SUBHEADINGS[key] ?? sentence(answer.label) });
      if (answer.places.length > 0) {
        blocks.push({
          type: "rows",
          rows:
            group.heading === "Transport"
              ? transportRows(key, answer)
              : placeRows(
                  answer,
                  undefined,
                  "everyday",
                  key === "places-of-worship" ? "worship" : undefined,
                ),
        });
      }
      const state = stateLine(answer);
      if (state) blocks.push(state);
    }
  }
  const map = buildSection5Map(input);
  if (map) blocks.push({ type: "map", map });

  // The regulated industrial sites no longer stand in
  // this section (BUG-081): the block is an air story
  // and stands in Section 4, with the air content.
  return section(5, "What's nearby", blocks);
}

// ------------------------------------------------------------------
// Section 7 — Home, costs & risks
// ------------------------------------------------------------------

// ------------------------------------------------------------------
// The Census chart cards (M8.2) — the Master's grid: the
// Age tile first, then the five tables in the Master's
// order (Tenure, Accommodation type, Ethnic group,
// Religion, Bedroom occupancy). Bars carry the
// percentage alone; the counts live in the caption,
// composed from the served rows (D13). Rows sort by
// share descending — the Master's order — with served
// order kept on ties.
// ------------------------------------------------------------------

// Exported for the outside-link registry (M8.7,
// lib/outside-links.ts): the Sources list links exactly
// these five Nomis datasets, so the robot's list derives
// from the same order the report serves.
export const CENSUS_GRID_ORDER = ["ts054", "ts044", "ts021", "ts030", "ts052"];

const CENSUS_COUNT_UNITS: Record<string, string> = {
  ts021: "residents",
  ts030: "residents",
  ts044: "households",
  ts052: "households",
};

function byShareDesc(rows: CensusRowServed[]): CensusRowServed[] {
  return [...rows].sort((a, b) => b.pct - a.pct);
}

function censusCountsCaption(table: CensusTableServed, rows: CensusRowServed[]): string {
  const unit = CENSUS_COUNT_UNITS[table.code] ?? "counted";
  let caption = `Counts, of ${count(table.total)} ${unit}: ${rows.map((row) => `${row.label} ${count(row.count)}`).join(" · ")}.`;
  if (table.code === "ts030") caption += " The religion question was voluntary in Census 2021.";
  if (table.code === "ts052")
    caption +=
      " Occupancy is the Census rating comparing bedrooms in the home with the bedrooms the ONS standard says the household needs.";
  return caption;
}

function censusBarsBlock(table: CensusTableServed): ReportBlock {
  const title = `${table.title} — Census 2021`;
  const bar = (row: CensusRowServed) => ({
    label: row.label,
    widthPct: row.pct,
    value: `${row.pct.toFixed(1)}%`,
  });
  if (table.code === "ts021" && table.groups) {
    // The five headline groups as bars; the detailed
    // categories compose into the caption under their
    // headline group (the loader files every category as
    // "{group}: {detail}", so the mapping is the label's
    // own prefix — never a load-time merge).
    const groups = byShareDesc(table.groups);
    const caption = `Counts, of ${count(table.total)} residents: ${groups
      .map((group) => {
        const details = byShareDesc(
          table.rows.filter((row) => row.label.startsWith(`${group.label}: `)),
        ).map((row) => `${row.label.slice(group.label.length + 2)} ${count(row.count)}`);
        return `${group.label} ${count(group.count)}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
      })
      .join(" · ")}.`;
    return barsBlock(title, groups.map(bar), caption);
  }
  if (table.code === "ts054") {
    // The Master's tenure form: the Owned total first,
    // its own split beside it, then the remaining
    // top-level tenures by share. The sub-parts of the
    // other totals (a part of Social rented, of Private
    // rented, of Shared ownership) are not charted — as
    // bars beside their own totals they would
    // double-count them; the bundle still serves them
    // at every depth that prints rows. The caption is
    // the Master's terse form: the table and its base.
    const owned = table.rows.find((row) => row.label === "Owned");
    let chartRows: CensusRowServed[];
    if (owned) {
      const splits = table.rows.filter((row) => row.label.startsWith("Owned: "));
      const others = byShareDesc(
        table.rows.filter((row) => row.label !== "Owned" && !row.label.includes(": ")),
      );
      chartRows = [owned, ...splits, ...others];
    } else {
      chartRows = byShareDesc(table.rows);
    }
    return barsBlock(
      title,
      chartRows.map(bar),
      // The table's own name in plain words (BUG-082):
      // the register code is bookkeeping and does not
      // stand in the report.
      `Tenure table: ${count(table.total)} households.`,
    );
  }
  const rows = byShareDesc(table.rows);
  return barsBlock(title, rows.map(bar), censusCountsCaption(table, rows));
}

// The Age card: the grid opens with the median-age
// tile, captioned with the product's honest basis —
// the median age is CALCULATED from the Census's
// single years of age (the brain's own served basis),
// never the sample's "published figure" wording. The
// age-bands table (TS007A) is not charted: the Master
// draws no age-bands bars (founder ruling, 20 Nov 2026).
function censusAgeCard(census: CensusSection): ReportBlock | null {
  if (!census.medianAge) return null;
  const value = census.medianAge.value;
  const subParts: string[] = [];
  if (census.msoaName) subParts.push(`MSOA ${census.msoaName}`);
  if (census.residentsTotal !== null)
    subParts.push(`${count(census.residentsTotal)} residents counted in this area's tables`);
  const baseParts: string[] = [];
  if (census.residentsTotal !== null) baseParts.push(`${count(census.residentsTotal)} residents`);
  if (census.householdsTotal !== null)
    baseParts.push(`${count(census.householdsTotal)} households`);
  return {
    type: "statTile",
    title: "Age — Census 2021",
    label: "Median age",
    value: `${value} years`,
    sub: subParts.length > 0 ? subParts.join(" · ") : null,
    caption: `Median age ${value} years, calculated from the Census's single years of age${census.msoaName ? ` for ${census.msoaName}` : ""}${baseParts.length > 0 ? ` (${baseParts.join(", ")})` : ""}.`,
  };
}

// The solar distinguisher (BUG-149(2), 22 Nov 2026):
// one small-print line after the solar figures — the
// potential is the location's sun, not panels fitted
// to this home.
export const SOLAR_PANELS_NOTE =
  "Solar potential is about the sun this location gets — it does not mean this home has panels fitted.";

// The EPC band scale as the sample report draws it
// (BUG-158): bands A–G, the register's colours, widths
// stepping down the scale, each band's score range. The
// scale is drawn WHOLE, always (BUG-238, 24 Nov 2026):
// the earlier five-band cut hid F and G from a Band B
// home's picture, so the scale read as ending at E — a
// visitor could not tell whether F and G existed at
// all. The home's band is always drawn, always the
// outlined one.
export const EPC_CHART_SCALE: {
  band: string;
  range: string;
  colour: string;
  widthPct: number;
  darkText: boolean;
}[] = [
  { band: "A", range: "92+", colour: "#00A651", widthPct: 46, darkText: false },
  { band: "B", range: "81–91", colour: "#19B459", widthPct: 58, darkText: false },
  { band: "C", range: "69–80", colour: "#8DCE46", widthPct: 66, darkText: false },
  { band: "D", range: "55–68", colour: "#E3C700", widthPct: 74, darkText: true },
  { band: "E", range: "39–54", colour: "#F0A35E", widthPct: 82, darkText: false },
  { band: "F", range: "21–38", colour: "#EB6A2C", widthPct: 90, darkText: false },
  { band: "G", range: "1–20", colour: "#D92323", widthPct: 98, darkText: false },
];

export function epcChartBlock(band: string, score: number): ReportBlock {
  const drawn = EPC_CHART_SCALE;
  return {
    type: "epc-chart",
    ariaLabel: `Energy rating scale, with this home at Band ${band}, score ${score}`,
    bars: drawn.map((entry) => ({
      band: entry.band,
      label: entry.band === band ? `${entry.band} — this home, ${score}` : entry.band,
      range: entry.range,
      colour: entry.colour,
      widthPct: entry.widthPct,
      darkText: entry.darkText,
      here: entry.band === band,
    })),
  };
}

// ------------------------------------------------------------------
// Planning applications, filed (D14, Phase 1, London)
// ------------------------------------------------------------------

// The filed circle's radius as the report words it —
// "0.31 miles", two decimals, the founder's ruling.
const PLANNING_RADIUS_LABEL = `${PLANNING_LONDON_RADIUS_MILES.toFixed(2)} miles`;

// The nearby groups (R4), in the sample's order:
// proposals first, then condition discharges,
// amendments, telecoms, tree works. Proposals show
// the top 10, the rest the top 5, each with its
// remainder count line.
const PLANNING_GROUP_DEFS: {
  category: PlanningLondonRow["category"];
  title: string;
  intro: string | null;
  singular: string;
  plural: string;
  cap: number;
}[] = [
  {
    category: "proposal",
    title: "Proposals",
    intro: null,
    singular: "proposal",
    plural: "proposals",
    cap: 10,
  },
  {
    category: "conditions",
    title: "Condition discharges",
    intro:
      "Details the council asked for as part of an existing permission, signed off one by one.",
    singular: "condition discharge",
    plural: "condition discharges",
    cap: 5,
  },
  {
    category: "amendments",
    title: "Amendments",
    intro: "Small changes to an existing permission.",
    singular: "amendment",
    plural: "amendments",
    cap: 5,
  },
  {
    category: "telecoms",
    title: "Telecoms",
    intro: "Phone masts and network equipment.",
    singular: "telecoms application",
    plural: "telecoms applications",
    cap: 5,
  },
  {
    category: "trees",
    title: "Tree works",
    intro: null,
    singular: "tree work",
    plural: "tree works",
    cap: 5,
  },
];

function planningRowLabel(row: PlanningLondonRow): string {
  const site = [row.siteNumber, row.street]
    .filter((part): part is string => Boolean(part))
    .join(" ");
  return site ? `${site} — ${row.reference}` : row.reference;
}

function planningRowDecisionLine(row: PlanningLondonRow): string {
  const parts: string[] = [];
  if (row.decisionNorm) parts.push(row.decisionNorm);
  if (row.validDate) parts.push(`Applied ${formatFiledDate(row.validDate)}`);
  parts.push(row.decisionDate ? `Decided ${formatFiledDate(row.decisionDate)}` : "No decision yet");
  return parts.join(" · ");
}

function planningReportRow(row: PlanningLondonRow, s106Keys: Set<string>): ReportRow {
  const key = row.uprn ?? row.siteKey;
  return {
    name: planningRowLabel(row),
    detail: row.description,
    tag: key !== null && s106Keys.has(key) ? "Section 106" : null,
    dist: `${row.distanceMiles.toFixed(2)} mi`,
    distBand: distanceBand("concern", row.distanceMiles),
    extra: [planningRowDecisionLine(row)],
    link: row.sourceUrl
      ? { label: "View the council's record for this application", href: row.sourceUrl }
      : row.registerSearchUrl
        ? { label: `View on ${row.borough}'s planning register`, href: row.registerSearchUrl }
        : undefined,
  };
}

function planningLeadLine(allRows: PlanningLondonRow[]): string {
  const counts = PLANNING_GROUP_DEFS.map((def) => ({
    def,
    n: allRows.filter((row) => row.category === def.category).length,
  }));
  const present = counts.filter((c) => c.n > 0);
  if (present.length === 0)
    return `No planning applications within ${PLANNING_RADIUS_LABEL} of this home in the last 3 years.`;
  const parts = present.map((c) => `${c.n} ${c.n === 1 ? c.def.singular : c.def.plural}`);
  const joined =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  const treesZero = counts.find((c) => c.def.category === "trees")?.n === 0;
  return `${joined} within ${PLANNING_RADIUS_LABEL} of this home in the last 3 years.${treesZero ? " No tree works." : ""}`;
}

function planningFiledBlocks(planning: PlanningApplicationsSection): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  const ownHistory = planning.ownHistory ?? [];
  const nearby = planning.nearby ?? [];
  const allRows = [...ownHistory, ...nearby];
  // The S106 join (R2): an S106 deed tags its proposal's
  // line, keyed on UPRN with the site key as fallback.
  // S106 rows themselves are never listed as rows.
  const s106Keys = new Set<string>();
  for (const row of allRows) {
    if (row.category !== "s106") continue;
    const key = row.uprn ?? row.siteKey;
    if (key !== null) s106Keys.add(key);
  }

  blocks.push({ type: "line", text: sentenceLine(planningLeadLine(allRows)) });

  // This home itself — complete and ungrouped (R4).
  blocks.push({ type: "sub3", text: "This home itself" });
  if (planning.ownChecked === false) {
    blocks.push({
      type: "rows",
      rows: [
        {
          name: "This home's own planning history couldn't be checked",
          detail:
            "No energy certificate gave this home's UPRN and no exact address match was found, so its own applications could not be separated from the nearby list below — they are in it, unmarked.",
          tag: null,
          dist: null,
          extra: [],
        },
      ],
    });
  } else if (ownHistory.length === 0) {
    blocks.push({
      type: "rows",
      rows: [
        {
          name: "No applications for this home",
          detail:
            "No planning applications for this home itself in the last 3 years. The check looked up this home's own records and found none — that is an answer, not a gap in the data.",
          tag: "Clear",
          dist: null,
          extra: [],
        },
      ],
    });
  } else {
    blocks.push({
      type: "rows",
      rows: ownHistory.map((row) => planningReportRow(row, s106Keys)),
    });
  }

  // The nearby groups (R4): nearest first, proposals
  // top 10, the rest top 5, each with its remainder
  // count line. Existing-use rows are omitted from the
  // nearby lists (R2) — on the home itself they show in
  // own-history above — and S106 rows never list, they
  // only tag.
  for (const def of PLANNING_GROUP_DEFS) {
    const groupRows = nearby.filter((row) => row.category === def.category);
    blocks.push({ type: "sub3", text: def.title });
    if (def.intro) blocks.push({ type: "note", text: def.intro });
    if (groupRows.length === 0) {
      blocks.push({
        type: "rows",
        rows: [
          {
            name: def.title,
            detail: `No ${def.plural} within ${PLANNING_RADIUS_LABEL} of this home in the last 3 years.`,
            tag: "Clear",
            dist: null,
            extra: [],
          },
        ],
      });
      continue;
    }
    blocks.push({
      type: "rows",
      rows: groupRows.slice(0, def.cap).map((row) => planningReportRow(row, s106Keys)),
    });
    const remainder = groupRows.length - def.cap;
    if (remainder > 0)
      blocks.push({
        type: "line",
        text: sentenceLine(
          `${remainder} more ${remainder === 1 ? def.singular : def.plural} within ${PLANNING_RADIUS_LABEL} in the last 3 years`,
        ),
      });
    if (def.category === "proposal" && (planning.refusedProposals ?? 0) > 0)
      blocks.push({
        type: "line",
        text: sentenceLine(
          `${planning.refusedProposals} of the ${planning.proposalCount} proposals were refused. A refusal is not final — the applicant may appeal or re-apply. Appeals themselves are not listed`,
        ),
      });
  }

  // The footnotes. Existing-use certificates are never
  // listed (R2 — the draft's pre-application clause is
  // stale now PREHH is included as a proposal). Where a
  // shown row links only to the borough search page, the
  // register note names the nearest row's borough — the
  // borough the home sits in, in the common case.
  blocks.push({
    type: "note",
    text: "Existing-use certificates are not listed here. An existing-use certificate confirms a use that is already lawful.",
  });
  const shownRows = [
    ...ownHistory,
    ...PLANNING_GROUP_DEFS.flatMap((def) =>
      nearby.filter((row) => row.category === def.category).slice(0, def.cap),
    ),
  ];
  const homeBorough = allRows[0]?.borough ?? null;
  if (homeBorough !== null && shownRows.some((row) => row.sourceUrl === null))
    blocks.push({
      type: "note",
      text: `Where the Datahub carries no per-record link, the row goes to ${homeBorough}'s planning register search page instead — enter the reference there to open the council's own record.`,
    });
  return blocks;
}

function section7(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const sections = areaSections(input);
  const { nearby } = input;
  if (!sections) return section(7, "Home, costs & risks", blocks);

  // Council tax.
  const tax = sections.councilTax;
  blocks.push({ type: "sub", text: "Council tax" });
  if (tax.line) blocks.push({ type: "line", text: tax.line });
  if (tax.state === "served" && tax.bands.length > 0) {
    blocks.push({
      type: "table",
      head: ["Band", "A year", "A month"],
      rows: tax.bands.map((band) => [band.band, band.labelPence, band.monthlyLabelPence]),
      caption: tax.bandsLine ?? undefined,
      align: ["left", "right", "right"],
    });
    // The D33 monthly line no longer stands here
    // (BUG-087): the sentence about spreading the year
    // evenly over 12 months restated what the table's
    // own month column already says. The table's month
    // column stays.
  }

  // Mortgage & stamp duty (M8.10, item (f)): the static
  // worked figures, on the website calculators' own
  // arithmetic and standard assumptions (D44), priced on
  // the home's own last recorded sale — the calculators'
  // basis. A home with no recorded sale carries no
  // figure and no block. Numbers only: no affordability
  // verdict, and these figures are never summed with the
  // council tax or energy lines around them. Scotland
  // and Wales charge their own taxes, so the stamp duty
  // figure gives way to the named nation line and its
  // official link (the D30 pattern) — no SDLT figure is
  // ever served for either nation. The Welsh line is
  // the report's own Land Transaction Tax wording
  // (founder ruling 23 Nov 2026); Scotland's remains
  // the calculators' line until M14.
  const soldForCosts = input.sold;
  const lastSale =
    soldForCosts.kind === "sold-prices" && "ownHistory" in soldForCosts
      ? soldForCosts.ownHistory[0]
      : undefined;
  if (input.resolution.rung === 1 && lastSale) {
    const price = lastSale.price;
    const mortgage = mortgageMonthly(
      price,
      defaultDeposit(price),
      MORTGAGE_DEFAULT_RATE_PCT,
      MORTGAGE_DEFAULT_TERM_YEARS,
    );
    blocks.push({ type: "sub", text: "Mortgage & stamp duty" });
    blocks.push({
      type: "line",
      text: `Worked on this home's last recorded sale price — ${formatPounds(price)} on ${formatFiledDate(lastSale.date)} — on the standard assumptions: a ${MORTGAGE_DEFAULT_DEPOSIT_PCT}% deposit, a ${MORTGAGE_DEFAULT_TERM_YEARS}-year term and a ${MORTGAGE_DEFAULT_RATE_PCT}% interest rate.`,
    });
    // BUG-137 (founder ruling 22 Nov 2026): the two
    // worked findings — the loan/monthly-payment line
    // and the stamp duty line (or the named nation line
    // standing in its place) — print as one bulleted
    // list; the basis line above stays the lead-in
    // prose. The official rates link below the list
    // takes the small-print dress (a noteLink): it is
    // furniture, not a finding, and no longer stands
    // at body size.
    const mortgageFindings: string[] = [];
    if (mortgage.sentence) mortgageFindings.push(mortgage.sentence);
    const nation = nationOfLsoa(
      "directory" in input.resolution ? input.resolution.directory.lsoaCode : null,
    );
    let ratesLink: { label: string; href: string };
    if (nation === "scotland") {
      mortgageFindings.push(sentenceLine(SCOTLAND_TAX_LINE));
      ratesLink = { label: SCOTLAND_TAX_LINK.label, href: SCOTLAND_TAX_LINK.url };
    } else if (nation === "wales") {
      // The report's own Welsh wording (founder ruling
      // 23 Nov 2026): Land Transaction Tax framing, not
      // the calculator card's line — the report is not
      // a calculator. Scotland's line above still
      // carries the calculator's wording until its own
      // change lands with M14.
      mortgageFindings.push(sentenceLine(WALES_TAX_LINE_REPORT));
      ratesLink = { label: WALES_TAX_LINK.label, href: WALES_TAX_LINK.url };
    } else {
      mortgageFindings.push(
        `Stamp duty on that price would be ${formatPounds(stampDuty(price, "moving"))} at the standard rates for a buyer moving from their own home.`,
      );
      ratesLink = { label: STAMP_DUTY_RATES_LINE, href: STAMP_DUTY_RATES_URL };
    }
    if (mortgageFindings.length > 0) blocks.push({ type: "list", items: mortgageFindings });
    blocks.push({ type: "noteLink", text: "", label: ratesLink.label, href: ratesLink.href });
    blocks.push({
      type: "note",
      text: "Illustration only — rates change, and this is not advice and not a verdict on what you can afford.",
    });
  }

  // Energy certificates.
  const epc = sections.epc;
  blocks.push({ type: "sub", text: "Energy certificates" });
  if (epc.line) blocks.push({ type: "line", text: epc.line });
  if (epc.state === "served" && epc.certificates.length > 0) {
    blocks.push({
      type: "table",
      head: ["Address", "Band", "Potential", "Floor area", "Assessed"],
      rows: epc.certificates.map((c) => [
        c.address,
        c.rating !== null ? `${c.band ?? "—"} (${c.rating})` : (c.band ?? "—"),
        c.potentialBand ?? "—",
        c.floorAreaSqM !== null ? `${c.floorAreaSqM} m²` : "—",
        // A composed cell starts with a capital like
        // every composed line (BUG-088): the served
        // assessment label is a lowercase fragment
        // ("predicted — a SAP assessment…").
        sentence(
          c.registrationDate
            ? `${c.assessmentLabel}, ${formatFiledDate(c.registrationDate)}`
            : c.assessmentLabel,
        ),
      ]),
      caption:
        epc.certificateCountAtPostcode !== null
          ? `${epc.certificateCountAtPostcode} certificates are held for this postcode.`
          : undefined,
      align: ["left", "left", "left", "right", "left"],
    });
    // The identities of the certificates the table
    // above prints as rows — BUG-120's test for whether
    // a certificate's own block may drop its restated
    // rating line.
    const tableCertificateNumbers = new Set(epc.certificates.map((c) => c.certificateNumber));
    for (const c of epc.certificates) {
      blocks.push({ type: "sub", text: c.address });
      // The certificate's own block states its rating
      // (BUG-089): the figure and the band, with the
      // explainer attached in the small-print treatment
      // — the block no longer opens with the explainer
      // and never states the number it exists to give.
      // BUG-120 (founder ruling 22 Nov 2026): where the
      // certificate is itself a row of the table above,
      // the restated "Energy rating: Band X (score N)"
      // line is dropped — the figure stands in the table
      // once, and the explainer note below now points at
      // it there. Where a certificate is NOT among the
      // table's rows, the line stays: it is then the only
      // place the figure appears.
      if (c.rating !== null && c.band !== null) {
        if (!tableCertificateNumbers.has(c.certificateNumber)) {
          blocks.push({
            type: "line",
            text: `Energy rating: Band ${c.band} (score ${c.rating}).`,
          });
        }
        if (c.ratingLine) blocks.push({ type: "note", text: c.ratingLine });
        // BUG-158: the band chart stands at the head of
        // the certificate's facts, where the sample
        // report places it — after the rating line and
        // the certificate's details, before the estimated
        // costs. Until this stack the chart existed only
        // as the sample's static drawing; generated
        // reports (the on-screen view and the printed
        // PDF twin, one renderer) never drew it. Each
        // certificate's block carries its own chart, from
        // its own served band and score.
        blocks.push(epcChartBlock(c.band, c.rating));
      } else if (c.ratingLine) {
        blocks.push({ type: "line", text: c.ratingLine });
      }
      for (const fact of c.solarFacts) blocks.push({ type: "line", text: fact });
      if (c.energyCosts) {
        blocks.push({ type: "line", text: c.energyCosts.line });
        if (c.energyCosts.potentialLine)
          blocks.push({ type: "line", text: c.energyCosts.potentialLine });
      }
      if (c.improvements) {
        blocks.push({ type: "sub", text: "Suggested improvements" });
        if (c.improvements.state === "served") {
          // The block's served introduction (M8.10, item
          // (h)): what these steps are — the register's
          // modelled steps for this home, in its order,
          // not advice. (The none-published state below
          // already prints its own line; it is not
          // doubled.)
          blocks.push({ type: "line", text: sentenceLine(c.improvements.line) });
          // Register sequence, each step under its own
          // name with its facts as a labelled bullet list
          // (BUG-091) — never the dot-separated run-on the
          // served step line composes, and never summed
          // (D41; the sample's "save about £34 a year"
          // line is not reproduced). A step the published
          // list names no name for stands under its
          // sequence; a fact the register does not file
          // for a step is simply absent from its list.
          // Each step is a NUMBERED layer-3 heading
          // (BUG-121, founder ruling 22 Nov 2026): the
          // register's sequence as a reading number —
          // "1 — Solar water heating" — semibold sentence
          // case, no rule, so the steps read as the
          // children of "Suggested improvements" they
          // are, not as its peers.
          c.improvements.steps.forEach((step, stepIndex) => {
            blocks.push({
              type: "sub3",
              text: `${stepIndex + 1} — ${
                step.name ??
                (step.sequence !== null ? `Step ${step.sequence}` : "Suggested improvement")
              }`,
            });
            const items: string[] = [];
            if (step.typicalSavingLabel)
              items.push(`Typical saving: ${step.typicalSavingLabel} a year`);
            if (step.indicativeCost) items.push(`Indicative cost: ${step.indicativeCost}`);
            if (step.energyRatingAfter !== null)
              items.push(`Energy rating after this step: ${step.energyRatingAfter}`);
            if (step.environmentalRatingAfter !== null)
              items.push(`Environmental rating after this step: ${step.environmentalRatingAfter}`);
            if (items.length > 0) blocks.push({ type: "list", items });
          });
        } else {
          blocks.push({ type: "line", text: c.improvements.line });
        }
        if (c.improvements.closingLine)
          blocks.push({ type: "line", text: c.improvements.closingLine });
      }
      if (c.construction) {
        // Construction (M8.10, decision D48): the
        // certificate's own recorded descriptions of how
        // this home is built, under its assessment above —
        // the seven element groups verbatim, "(assumed)"
        // markers untidied, absent groups in their named
        // not-recorded state. The basis line and the
        // U-value line stand as served: a U-value appears
        // only as text inside a recorded description,
        // never as a number of ours, and per-element
        // ratings are never printed (the served shape
        // carries none).
        blocks.push({ type: "sub", text: "Construction" });
        blocks.push({ type: "line", text: sentenceLine(c.construction.line) });
        blocks.push({
          type: "list",
          items: c.construction.groups.map((group) => sentenceLine(group.line)),
        });
        if (c.construction.uValueLine)
          blocks.push({ type: "line", text: sentenceLine(c.construction.uValueLine) });
      }
    }
    if (epc.spread) {
      // D34: the spread counts certificates, not homes.
      // The distribution chart (M8.10(e)'s chart, moved
      // up into this step by the founder's ruling of
      // 20 Nov 2026 so every chart is built in one step):
      // one bar chart per assessment kind, band counts
      // as served in the brain's own A–G order, widths
      // relative to the row's largest band; each row's
      // served line becomes the chart's caption, so
      // every figure the prose carried survives the
      // swap. The checked home's own band is never
      // marked on or against the spread — the chart
      // model carries no home marker at all.
      blocks.push({ type: "sub", text: "Certificates at this postcode" });
      blocks.push({ type: "line", text: epc.spread.grainLine });
      for (const row of epc.spread.rows) {
        const largest = Math.max(0, ...row.bands.map((band) => band.count));
        blocks.push(
          barsBlock(
            row.kind === "predicted"
              ? "Band spread — predicted (SAP) certificates"
              : "Band spread — assessments of existing homes (RdSAP)",
            row.bands.map((band) => ({
              label: band.band ? `Band ${band.band}` : "No band recorded",
              widthPct: largest > 0 ? (band.count / largest) * 100 : 0,
              value: count(band.count),
            })),
            row.line,
          ),
        );
      }
      // The spread's certificates-not-homes explainer no
      // longer stands in the report (BUG-092): the
      // workings stand on the energy How-we-check page,
      // which Section 10 links. The spread's grain line
      // and its per-row captions stay, as they stood.
    }
  }

  // Solar (print-check item 23c): the served line is one
  // dense paragraph of modelling facts; where the served
  // basis is complete, the block prints as separate short
  // lines instead — the generation figure, the sunshine
  // figure, the standard system's assumptions, and the
  // radiation source with its year span — each composed
  // from the served structured facts, never re-wording a
  // figure. Where the basis is incomplete (an older
  // filing), the served line and basis line stand as
  // before, in the section itself (founder requirement,
  // 15 Nov 2026).
  const solar = sections.solar;
  blocks.push({ type: "sub", text: "Solar potential" });
  const solarBasis = solar.state === "served" ? solar.basis : null;
  if (
    solarBasis &&
    typeof solarBasis.radiationDb === "string" &&
    solarBasis.radiationDb !== "" &&
    solar.yieldKwhPerKwp !== null &&
    solar.irradiationKwhM2 !== null
  ) {
    const assumptions: string[] = [
      `${solarBasis.peakPowerKwp} kWp of panels`,
      "unshaded",
      "south-facing",
      ...(solarBasis.slopeDeg !== null ? [`${solarBasis.slopeDeg}° slope`] : []),
      ...(solarBasis.systemLossPct !== null ? [`${solarBasis.systemLossPct}% system losses`] : []),
    ];
    blocks.push({
      type: "list",
      items: [
        `A standard 1 kWp system at this location is modelled to generate about ${solar.yieldKwhPerKwp} kWh in a year.`,
        `The sunshine figure behind it is ${solar.irradiationKwhM2} kWh per square metre in a year.`,
        `The standard system: ${assumptions.join(", ")}.`,
        `Radiation data: ${solarBasis.radiationDb}${solarBasis.yearMin !== null && solarBasis.yearMax !== null ? `, ${solarBasis.yearMin}–${solarBasis.yearMax}` : ""}.`,
      ],
    });
  } else {
    if (solar.line) blocks.push({ type: "line", text: solar.line });
    if (solar.basisLine) blocks.push({ type: "line", text: solar.basisLine });
  }
  // BUG-149(2) (22 Nov 2026): the distinguisher, as
  // small print after the figures — the block is easily
  // misread as saying the home has panels. The brain's
  // own explainer carries the modelling basis; this one
  // line carries only the distinction.
  blocks.push({ type: "note", text: SOLAR_PANELS_NOTE });

  // EV charging, in the format's grouped form. Its two
  // halves are layer-3 headings under "EV charging"
  // (BUG-119): semibold sentence case, no rule — the
  // parent/child step the heading audit found missing.
  blocks.push({ type: "sub", text: "EV charging" });
  blocks.push({ type: "sub3", text: "At home" });
  blocks.push({
    type: "line",
    text: "Home charge points are not something this check can see — it covers the public charge points below.",
  });
  blocks.push({ type: "sub3", text: "Public chargers" });
  const chargers = category(nearby, "ev-chargers");
  if (chargers) {
    // The charger pills colour on the EV family
    // (BUG-123): green within a mile, orange to three,
    // red beyond — a driver's reach, not the everyday
    // bands.
    if (chargers.places.length > 0)
      blocks.push({ type: "rows", rows: placeRows(chargers, undefined, "ev") });
    const state = stateLine(chargers);
    if (state) blocks.push(state);
  }

  // Broadband and mobile at report depth (M8.10, item
  // (g); decision D36). The free page and the short
  // bundle keep the gigabit headline only — everything
  // beneath the headline stands in the report alone.
  const broadband = sections.broadband;
  blocks.push({ type: "sub", text: "Broadband" });
  // The threshold lines print as a bulleted list
  // (BUG-122, founder ruling 22 Nov 2026): superfast
  // and ultrafast, each the share of premises in this
  // postcode, as served — and the gigabit-capable line
  // heads the same list as its first item (BUG-138):
  // it stood above the list as a plain paragraph,
  // reading as a stray headline over its own bullets.
  // Where no threshold lines serve (the not-filed
  // state), the gigabit line keeps its standalone form
  // — it is then the block's state line, not a finding
  // among findings. The "300 Mbit/s or more" line no
  // longer stands here — it duplicates the band
  // table's fastest row, and the gigabit item above
  // already carries the technology story. No line
  // separates full fibre from the other
  // gigabit-capable technologies, because the data
  // does not (the section's explainer, in Section 10's
  // sources, says so) — no full-fibre claim is made.
  const thresholdLines = [broadband.superfastLine, broadband.ultrafast100Line].filter(
    (line): line is string => typeof line === "string",
  );
  if (thresholdLines.length > 0) {
    blocks.push({
      type: "list",
      items: [broadband.line, ...thresholdLines]
        .filter((line): line is string => typeof line === "string")
        .map((line) => sentenceLine(line)),
    });
  } else if (broadband.line) {
    blocks.push({ type: "line", text: broadband.line });
  }
  // ONE small-print line above the band table ties the
  // three systems together (BUG-122): the bands split
  // the same premises and add to 100%, superfast is the
  // two fastest bands combined, and the gigabit figure
  // is counted by network technology, not taken from
  // the table.
  if (broadband.bands.length > 0) blocks.push({ type: "note", text: BROADBAND_TIE_LINE });
  // The bands explanation stands as the bands table's
  // own caption (BUG-094) — attached under the table it
  // explains, travelling with the block. Where no bands
  // table serves, it keeps its note form, after the
  // threshold list.
  if (broadband.bandsLine && broadband.bands.length === 0)
    blocks.push({ type: "note", text: broadband.bandsLine });
  // The six speed bands as a table: each band is the
  // share of premises in this postcode whose maximum
  // predicted download speed falls in that range (the
  // bandsLine is the table's caption, beneath it).
  if (broadband.bands.length > 0) {
    blocks.push({
      type: "table",
      head: ["Maximum predicted download speed", "Share of premises"],
      rows: broadband.bands.map((band) => [band.label, `${sharePct(band.pct)}%`]),
      caption: broadband.bandsLine ?? undefined,
      align: ["left", "right"],
    });
  }
  // The unclassified share, named where the bands do not
  // cover the postcode's premises — derived and named by
  // the brain, never silently absorbed into the bands.
  if (broadband.unclassifiedLine)
    blocks.push({ type: "line", text: sentenceLine(broadband.unclassifiedLine) });
  const mobile = sections.mobile;
  blocks.push({ type: "sub", text: "Mobile coverage" });
  // The mobile block in its second-pass form (BUG-095):
  // each service as a short bullet carrying its lead
  // figure alone, the indoor figure in the same form
  // where one is published (4G only) — then ONE
  // small-print basis line after them (modelled, at
  // least one network, the share of premises in the
  // named council area; repositioned by BUG-124). The served
  // lines' repeated "at least one mobile network is
  // modelled…" clause no longer prints service by
  // service; the basis line states it once, for all of
  // them. A service or figure Ofcom does not publish
  // stands in the same bullet form, named as not
  // published — never a 0.
  if (mobile.state === "served" && mobile.council) {
    const bullets: string[] = [];
    for (const service of mobile.services) {
      const lead = MOBILE_SERVICE_LEADS[service.service] ?? service.label;
      if (service.state !== "served" || !service.outdoor) {
        bullets.push(`${lead}: not published by Ofcom in this release.`);
        continue;
      }
      bullets.push(
        service.outdoor.atLeastOneOperatorPct !== null
          ? `${lead}: ${sharePct(service.outdoor.atLeastOneOperatorPct)}%.`
          : `${lead}: not published.`,
      );
      if (service.indoor) {
        bullets.push(
          service.indoor.atLeastOneOperatorPct !== null
            ? `${lead} indoors: ${sharePct(service.indoor.atLeastOneOperatorPct)}%.`
            : `${lead} indoors: not published.`,
        );
      }
    }
    if (bullets.length > 0) blocks.push({ type: "list", items: bullets });
    // The basis line stands AFTER the figures it
    // explains (BUG-124, founder ruling 22 Nov 2026 —
    // small print never precedes its data). It used to
    // open the block, wearing its hairline above
    // "MOBILE COVERAGE" in the founder's screenshots.
    blocks.push({
      type: "note",
      text: `Modelled by Ofcom for the whole ${mobile.council} council area: each figure is the share of premises where at least one mobile network is modelled to have coverage. It is not a measurement at this home.`,
    });
  } else if (mobile.line) {
    blocks.push({ type: "line", text: mobile.line });
  }
  // The provider caveat (M8.11, carried in from the
  // 18 Nov gap check): the sample's one line for the
  // broadband and mobile figures together — the shares
  // are the postcode's and the council area's, never a
  // promise about this home's own package. One
  // small-print note closing the two blocks, in the
  // sample's words (the same caveat the results page
  // appends to its broadband line).
  if (broadband.state === "served" || mobile.state === "served")
    blocks.push({
      type: "note",
      text: "Broadband and mobile: the exact package at this home varies by provider.",
    });

  // Planning constraints & land (BUG-212, Sample 2
  // "Grouped by answer", founder pick 24 Nov 2026): the
  // four polygon layers print as grouped rows — findings
  // first (each its own named row with its tag and
  // distance pill), then anything the data could not
  // check, Article 4 last — the same grouping the free
  // page draws (lib/results.ts groupPlanningConstraints).
  // Brownfield stays out of this group: it keeps its own
  // full form below (the count line and its site rows),
  // so grouping it here would duplicate it.
  const constraints = sections.constraints;
  blocks.push({ type: "sub", text: "Planning constraints & land" });
  {
    const keyByLayer: Record<string, PlanningConstraintInput["key"]> = {
      conservation_area: "conservation",
      article_4_area: "article4",
      green_belt: "greenBelt",
      built_up_area: "builtUp",
    };
    const inputs: PlanningConstraintInput[] = [
      constraints.conservationArea,
      constraints.article4,
      constraints.greenBelt,
      constraints.builtUpArea,
    ].map((layer) => {
      const nearest = layer.nearest ?? layer.beyondNearest;
      return {
        key: keyByLayer[layer.layer] ?? "conservation",
        label: layer.label,
        feature: POLYGON_FEATURE_NAMES[layer.layer] ?? "area",
        state: layer.state,
        fact: polygonFact(layer),
        line: layer.line,
        nearestName: nearest?.name ?? null,
        nearestMiles: nearest ? nearest.miles : null,
        beyond: layer.beyondLine !== null,
        radiusMiles: RADIUS_MILES,
        radiusInLine: false,
      };
    });
    const groups = groupPlanningConstraints(inputs);
    if (groups.findingsHead) {
      blocks.push({ type: "sub3", text: groups.findingsHead });
      blocks.push({
        type: "rows",
        rows: groups.findings.map((finding) => ({
          name: finding.label,
          detail: finding.text,
          tag: finding.tag,
          dist: finding.miles !== null ? `nearest ${formatMiles(finding.miles)} mi` : null,
          distBand: finding.miles !== null ? distanceBand("concern", finding.miles) : undefined,
          extra: [],
        })),
      });
    }
    if (groups.uncheckable.length > 0) {
      blocks.push({ type: "sub3", text: "Could not be checked" });
      blocks.push({
        type: "rows",
        rows: groups.uncheckable.map((entry) => ({
          name: entry.label,
          detail: entry.text,
          tag: entry.tag,
          dist: null,
          extra: [],
        })),
      });
    }
  }
  // The planning group's small print (BUG-125, founder
  // ruling 22 Nov 2026): a one-line distinguisher after
  // the block, telling the reader what kind of fact the
  // block holds, then a one-line definition for each
  // opaque term the block actually engages — a
  // designation's definition stands where the home is
  // inside that designation, which is when the term
  // bites.
  blocks.push({
    type: "note",
    text: "Planning constraints are the designations already in force over this home and its plot — what is already protected or restricted here.",
  });
  if (constraints.conservationArea.state === "inside")
    blocks.push({
      type: "note",
      text: "A conservation area is an area the council has designated for its special architectural or historic character, where extra planning controls protect that character.",
    });
  if (constraints.article4.state === "inside")
    blocks.push({
      type: "note",
      text: "An Article 4 direction removes some permitted development rights — the changes a householder can usually make without applying for permission — so those changes need a planning application in the area it covers.",
    });
  if (constraints.greenBelt.state === "inside")
    blocks.push({
      type: "note",
      text: "Green belt is land kept permanently open to stop towns spreading into the countryside — building on it is tightly restricted.",
    });

  // Planning applications (the D31 hand-off: the
  // council's register, never a count and never a named
  // list) stand directly after Planning constraints &
  // land (BUG-125): the block moved here from Section 6
  // so the two planning blocks stand together, each
  // with its distinguisher — proposals asked for,
  // against designations already in force. Filed (D14,
  // Phase 1, London) the block renders the filed answer
  // instead: own history first, then the nearby groups.
  const planning = sections.planningApplications;
  blocks.push({ type: "sub", text: "Planning applications" });
  if (planning.state === "filed") {
    blocks.push(...planningFiledBlocks(planning));
  } else {
    blocks.push({ type: "line", text: sentenceLine(planning.line) });
    if (planning.link)
      blocks.push({
        type: "lineLink",
        text: "",
        label: planning.link.label,
        href: planning.link.url,
      });
  }
  blocks.push({
    type: "note",
    text: "Planning applications are proposals other people have made to the council near this home — things asked for, not yet decided or built.",
  });

  // Brownfield land in full (M8.10, item (i); decision
  // D41): the count line or the gated absence line as
  // served — a "none found" only ever stands for a
  // council positively recorded in the supplier gate —
  // then the recorded sites nearest the point as rows:
  // the register's address label, its distance, and the
  // register's own facts for the site (its size, its
  // planning permission status, the net dwellings it
  // publishes) where the site carries them. The beyond
  // line stands where it serves. A recorded site is a
  // site recorded near the point, never a finding about
  // this home's plot — the register files a point per
  // site, not a boundary.
  const brownfield = constraints.brownfield;
  blocks.push({ type: "sub", text: "Brownfield land" });
  blocks.push({ type: "line", text: sentenceLine(brownfield.line) });
  if (brownfield.within.length > 0) {
    blocks.push({
      type: "rows",
      rows: brownfield.within.map((site) => ({
        name: site.label,
        detail: site.hectaresLine ? sentence(site.hectaresLine) : null,
        tag: null,
        dist: `${formatMiles(site.miles)} mi`,
        // BUG-126: a brownfield site's pill inverts to
        // the concern family — a recorded development
        // site close by is the thing a buyer weighs, so
        // red within a mile, orange to three, green
        // beyond (the industrial-sites mechanism).
        distBand: distanceBand("concern", site.miles),
        extra: [site.statusLine, site.dwellingsLine]
          .filter((line): line is string => line !== null)
          .map((line) => sentenceLine(line)),
      })),
    });
  }
  if (brownfield.beyondLine)
    blocks.push({ type: "line", text: sentenceLine(brownfield.beyondLine) });
  // The term's one-line definition (BUG-125), in small
  // print after the block's findings.
  blocks.push({
    type: "note",
    text: "Brownfield land is land that has been built on before, registered by the council as suitable for redevelopment.",
  });

  // Listed buildings & heritage (item 23): the named
  // buildings keep their rows; every other line of the
  // block — the absence lines for the registers that hold
  // nothing here, the at-point line, the local-lists line
  // — prints as ONE bullet list in the same order, not a
  // stack of look-alike paragraphs. Where buildings are
  // named, the listed line still leads the rows as
  // before; where none are, it takes its place in the
  // list.
  const heritage = sections.heritage;
  blocks.push({ type: "sub", text: "Listed buildings & heritage" });
  if (heritage.listed.within.length > 0) {
    blocks.push({ type: "line", text: sentenceLine(heritage.listed.line) });
    blocks.push({
      type: "rows",
      rows: heritage.listed.within.map((place) => ({
        // BUG-250 (24 Nov 2026): the register files the
        // name in all caps ("CHURCH OF ST LUKE") — the
        // display title-cases it; the filed value is
        // untouched.
        name: place.name ? titleCaseName(place.name) : `Listed building, grade ${place.grade}`,
        detail: `Grade ${place.grade}`,
        tag: null,
        dist: `${formatMiles(place.miles)} mi`,
        distBand: distanceBand("everyday", place.miles),
        extra: [],
      })),
    });
  }
  // BUG-127 (founder ruling 22 Nov 2026): each other
  // designation is ONE bullet carrying its whole
  // finding in a single sentence — the absence (or the
  // inside finding) with its nearest named in the same
  // bullet, and the nearest named ONLY when it stands
  // within the 2-mile frame. The far-away tails the
  // brain's beyond lines used to print (a wreck 32.876
  // miles away, at raw three-decimal precision) are
  // gone: every distance here is composed from the
  // served figure at the report's one decimal. The
  // coverage states (a register not filed, not
  // published, or covering England only) are not
  // findings — they demote to small print after the
  // bullets, with the local-lists line.
  const heritageLines: string[] = [];
  const heritageNotes: string[] = [];
  if (heritage.listed.within.length === 0) {
    heritageLines.push(sentenceLine(heritage.listed.line));
    // The listed lead's own beyond sentence, recomposed
    // from the served parts at one decimal (the brain's
    // line carries its raw miles; the results page's
    // BUG-014 rule, applied here as everywhere).
    if (heritage.listed.beyondNearest) {
      const beyond = heritage.listed.beyondNearest;
      heritageLines.push(
        `None within 2 miles — the nearest listed building is ${beyond.name ? titleCaseName(beyond.name) : "an unnamed listed building"} (grade ${beyond.grade}), ${formatMiles(beyond.miles)} miles away.`,
      );
    }
  }
  if (heritage.atPoint.state === "recorded")
    heritageLines.push(sentenceLine(heritage.atPoint.line));
  if (heritage.atPoint.state === "needs-exact-home")
    heritageLines.push(sentenceLine(heritage.atPoint.reason));
  for (const layer of [
    heritage.monuments,
    heritage.worldHeritageSites,
    heritage.battlefields,
    heritage.protectedWrecks,
    heritage.worldHeritageBufferZones,
    heritage.parksAndGardens,
  ]) {
    if (layer.state === "inside") {
      heritageLines.push(sentenceLine(layer.line));
    } else if (layer.state === "none-found") {
      heritageLines.push(
        layer.nearest && layer.nearest.miles <= 2
          ? `${sentenceLine(layer.line)} The nearest is ${layer.nearest.name ?? "an unnamed designation"}, ${formatMiles(layer.nearest.miles)} miles away.`
          : sentenceLine(layer.line),
      );
    } else {
      heritageNotes.push(sentenceLine(layer.line));
    }
  }
  if (heritage.localListsLine) heritageNotes.push(sentenceLine(heritage.localListsLine));
  if (heritageLines.length > 0) blocks.push({ type: "list", items: heritageLines });
  for (const note of heritageNotes) blocks.push({ type: "note", text: note });
  // The listed term's one-line definition (BUG-125) and
  // the designations' set line (BUG-127): small print
  // after the block's data.
  blocks.push({
    type: "note",
    text: "A listed building is on the national list for its special architectural or historic interest and is protected by law — changing or demolishing it needs special consent from the council.",
  });
  blocks.push({
    type: "note",
    text: "The designations above are the national registers' own categories — what each one protects stands on the planning How-we-check page, linked at the end of this section.",
  });

  // Building safety (M8.10, decision D17) — served in
  // full by the bundle and, until this step, rendered
  // nowhere in the report (BUG-062). The register half
  // asserts nothing about this building: the hand-off
  // line with the official search link where the brain
  // serves them, or the houses scope line where it
  // serves that instead — never a registered or
  // not-registered verdict. The tribunal half prints
  // its line in the bundle's locked as-at wording, with
  // the grouped per-building decisions beneath it where
  // carried — never "no tribunal decisions found": the
  // served none-filed line is the one bounded claim,
  // and the explainer closing the block carries
  // everything that line does not mean.
  const buildingSafety = sections.buildingSafety;
  blocks.push({ type: "sub", text: "Building safety" });
  if (buildingSafety.register.line) {
    blocks.push({ type: "line", text: sentenceLine(buildingSafety.register.line) });
    if (buildingSafety.register.link) {
      blocks.push({
        type: "lineLink",
        text: "",
        label: buildingSafety.register.link.label,
        href: buildingSafety.register.link.url,
      });
    }
  }
  if (buildingSafety.tribunal.line) {
    blocks.push({ type: "line", text: sentenceLine(buildingSafety.tribunal.line) });
  }
  for (const group of buildingSafety.tribunal.groups ?? []) {
    blocks.push({
      type: "boldLine",
      text: group.isHomeBuilding
        ? `${group.buildingName} — this home's building`
        : group.buildingName,
    });
    blocks.push({
      type: "list",
      items: group.decisions.map((decision) => sentenceLine(decision.line)),
    });
    // One small-print link per decision, after the
    // group's data (founder ruling 23 Nov 2026: "add
    // them as planned — very small print"; BUG-124
    // small print after the data, BUG-128's 0.62rem
    // measure — the noteLink form, as the rates link
    // above takes). Every served decision carries its
    // GOV.UK page (sourceUrl, filed with the record),
    // so a link stands wherever a decision stands.
    for (const decision of group.decisions) {
      blocks.push({
        type: "noteLink",
        text: "",
        label: `Read the decision on GOV.UK — ${decision.caseRef}`,
        href: decision.sourceUrl,
      });
    }
  }
  // BUG-128 (founder ruling 22 Nov 2026): the block's
  // long explainer no longer prints here — it filled a
  // page of italics in the founder's flat report. One
  // short small-print line stands in its place, and the
  // full text lives on the building-safety How-we-check
  // page, which this section's link line names. (The
  // bundle still serves the explainer; the report
  // simply no longer prints it.)
  if (buildingSafety.explainer)
    blocks.push({
      type: "note",
      text: "The two records answer different questions, and each has limits — what they can and cannot show stands on the building-safety How-we-check page, linked at the end of this section.",
    });

  // Nature & protected areas (item 23), rebuilt by
  // BUG-129 (founder ruling 22 Nov 2026): the count
  // line, then the grouped designated places the
  // bundle serves as NAMED ROWS under it — the block
  // used to serve the count and never name the places
  // (Birkdale's three SSSIs stood behind "3 designated
  // places within 2 miles" with no names anywhere).
  // Each row: the place's name, its designation stack
  // in the brain's plain words, and its distance pill
  // on the everyday bands. The woodland and habitat
  // findings follow as bullets; the coverage lines —
  // the filed-count guard's designations line and the
  // Ancient Woodland Inventory's provisional caveat —
  // demote to small print under the findings they
  // qualify (BUG-124's after-the-data rule).
  const nature = sections.nature;
  blocks.push({ type: "sub", text: "Nature & protected areas" });
  // The count group (coverage, count, and the beyond
  // line where no place stands within) prints as one
  // bullet list; the named rows stand under it; the
  // woodland and habitat findings follow as their own
  // list.
  const leadLines: string[] = [];
  if (nature.coverageLine) leadLines.push(sentenceLine(nature.coverageLine));
  if (nature.placesLine) leadLines.push(sentenceLine(nature.placesLine));
  // The beyond sentence recomposed from the served
  // place at one decimal (the brain's beyondLine
  // carries its raw miles — the BUG-014 rule).
  if (nature.beyondPlace)
    leadLines.push(
      `No designated site within 2 miles — the nearest is ${nature.beyondPlace.line}, ${formatMiles(nature.beyondPlace.miles)} miles away.`,
    );
  // The habitat finding likewise: composed from the
  // served nearest where one stands, so its distance
  // prints at the report's one decimal, never the
  // brain's raw figure.
  const habitat = nature.priorityHabitat;
  const habitatLine =
    habitat.state === "served" && habitat.nearest
      ? habitat.nearest.miles === 0
        ? `Priority habitat recorded at this postcode point: ${habitat.nearest.habitat}.`
        : `Nearest recorded priority habitat: ${habitat.nearest.habitat}, ${formatMiles(habitat.nearest.miles)} miles away.`
      : sentenceLine(habitat.line);
  const tailLines: string[] = [sentenceLine(nature.ancientWoodland.line), habitatLine];
  if (leadLines.length > 0) blocks.push({ type: "list", items: leadLines });
  if (nature.places.length > 0) {
    blocks.push({
      type: "rows",
      rows: nature.places.map((place) => {
        const displayName = place.name ?? "an unnamed site";
        return {
          name: displayName,
          detail: place.line.startsWith(`${displayName} — `)
            ? place.line.slice(displayName.length + 3)
            : place.line,
          tag: null,
          dist: `${formatMiles(place.miles)} mi`,
          distBand: distanceBand("everyday", place.miles),
          extra: [],
        };
      }),
    });
  }
  if (tailLines.length > 0) blocks.push({ type: "list", items: tailLines });
  if (nature.designationsLine)
    blocks.push({ type: "note", text: sentenceLine(nature.designationsLine) });
  if (nature.ancientWoodlandInventoryLine)
    blocks.push({ type: "note", text: sentenceLine(nature.ancientWoodlandInventoryLine) });

  // The area in numbers no longer stands in this section
  // (item 14): the Census and deprivation block is a
  // neighbourhood fact and opens Section 6, "The
  // neighbourhood" (see section6 below).
  return section(7, "Home, costs & risks", blocks);
}

// ------------------------------------------------------------------
// Section 6 — The neighbourhood
// ------------------------------------------------------------------

// The broadband block's tie line (BUG-122, founder
// ruling 22 Nov 2026): the one small-print line that
// reconciles the headline, the threshold bullets and
// the band table. "The two fastest bands" is the
// founder's "top two rows" stated against the table's
// printed order, which runs slowest first — the two
// fastest bands are its last two rows.
const BROADBAND_TIE_LINE =
  "The bands in the table below split the same premises in this postcode between them and add up to 100%: superfast is the two fastest bands added together. The gigabit figure above is counted by network technology, not taken from the table.";

// The deprivation block's one explaining note (M8.11):
// the founder-adopted words, verbatim — the prep's draft
// was adopted unamended on 21 Nov 2026, so this string is
// never re-drafted here.
const DEPRIVATION_NOTE =
  "Each line ranks this area against every other small area in England on that measure — 'among the more deprived 40 percent' means 60 in every 100 areas rank better off on it.";

// The plain-words lead for each mobile service the Ofcom
// data holds (item 16), keyed by the brain's service key;
// a key this table does not know falls back to the
// publisher's own served label.
const MOBILE_SERVICE_LEADS: Record<string, string> = {
  voice: "Voice calls",
  "4g": "4G data",
  "5g_high_confidence": "5G data (high confidence)",
  "5g_very_high_confidence": "5G data (very high confidence)",
  "5g_sa_high_confidence": "5G standalone data (high confidence)",
  "5g_sa_very_high_confidence": "5G standalone data (very high confidence)",
};

function section6(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const sections = areaSections(input);
  if (!sections) return section(6, "The neighbourhood", blocks);

  // The area in numbers — demographics, led by the IMD
  // decile-in-words line in its ruled sentence form (the
  // bundle's own served line; no score, no rank, scope
  // (g)), then the Census tables as published, with the
  // social-rented share also standing as its own explicit
  // line (scope (d)).
  const imd = sections.imd;
  const census = sections.census;
  blocks.push({ type: "sub", text: "The area in numbers — Census 2021" });
  // The sample's opening bullets (BUG-058): bold lead-ins
  // naming the deprivation position, the Census area and
  // its headline counts, and the area's classification.
  // The deprivation figure keeps the ruled words form —
  // the decile in words, never a bare figure or a rank
  // (carve-out X1/X5, D26 governs over the sample's
  // numeral here, as it governed at M8.1). The
  // classification bullet composes only what the served
  // directory carries (ward, council, region): no bundle
  // serves a rural/urban classification, a parish or a
  // constituency, so those elements of the sample's
  // bullet are not composed — inventing them is not an
  // option, and the gap is named in the batch report.
  const censusIntro: ReportRichLine[] = [];
  if (imd.state === "served" && imd.decile !== null && imd.lsoaName) {
    censusIntro.push([
      boldSeg("Deprivation:"),
      seg(
        ` this neighbourhood (LSOA ${imd.lsoaName}) is ${decileWords(imd.decile)} on the Indices of Deprivation 2025.`,
      ),
    ]);
  }
  if (census.state === "served" && census.msoaName) {
    const stats: string[] = [];
    if (census.residentsTotal !== null) stats.push(`${count(census.residentsTotal)} residents`);
    if (census.householdsTotal !== null) stats.push(`${count(census.householdsTotal)} households`);
    if (census.medianAge) stats.push(`median age ${census.medianAge.value}`);
    censusIntro.push([
      boldSeg("Census area:"),
      seg(` MSOA ${census.msoaName}${stats.length > 0 ? " — " : ""}`),
      ...(stats.length > 0 ? [boldSeg(stats.join(", "))] : []),
      seg(
        ". The tables below are the published Census 2021 figures for this area — counts and percentages exactly as the ONS published them.",
      ),
    ]);
  }
  const directory =
    input.resolution.rung === 1 || input.resolution.rung === 2 ? input.resolution.directory : null;
  // BUG-106: a Scotland/NI home is never labelled with
  // the filed English council/ward/LSOA as if local —
  // border postcodes file English area labels from their
  // centre point (Gretna: "Ward: Longtown · Council:
  // Cumberland"). The block serves its not-covered line
  // instead (below, after the intro list).
  const directoryNation = directory ? nationOfPostcode(directory.postcode) : null;
  if (directory && !directoryNation && (directory.ward || directory.council)) {
    const parts = [
      directory.ward ? `Ward: ${displayText(directory.ward)}` : null,
      directory.council ? `Council: ${displayText(directory.council)}` : null,
      directory.region ? displayText(directory.region) : null,
    ].filter((part): part is string => part !== null);
    censusIntro.push([boldSeg("Classification:"), seg(` ${parts.join(" · ")}.`)]);
  }
  if (censusIntro.length > 0) blocks.push({ type: "richList", items: censusIntro });
  if (directoryNation) {
    blocks.push({
      type: "line",
      text: `Area classification is not covered for this home in ${directoryNation === "scotland" ? "Scotland" : "Northern Ireland"} — the area labels filed for this postcode point are England's, so no council, ward or small-area label is shown as this home's own.`,
    });
  }
  if (imd.state !== "served" && imd.line)
    blocks.push({ type: "line", text: sentenceLine(imd.line) });
  if (imd.state === "served" && imd.domains.length > 0) {
    // The domains' lead labels print bold, like every
    // other labelled bullet in the report (item 22).
    blocks.push({
      type: "richList",
      items: imd.domains.map((domain) => [
        boldSeg(`${domain.name}:`),
        seg(` ${decileWords(domain.decile)}.`),
      ]),
    });
  }
  // The deprivation note (M8.11): the decile-in-words
  // lines are the report's clearest unexplained hard
  // figure — every line is a ranking against every other
  // small area in England, and nothing in the lines
  // themselves says what the ranking means. One
  // small-print note for the block, in the words the
  // founder adopted unamended (M8.11 prep, 21 Nov 2026),
  // standing wherever the deprivation lines stand.
  if (imd.state === "served" && imd.decile !== null)
    blocks.push({ type: "note", text: DEPRIVATION_NOTE });
  if (census.state !== "served" && census.line)
    blocks.push({ type: "line", text: sentenceLine(census.line) });
  // The Census charts in the Master's grid (M8.2): the
  // median-age tile opens the grid, then the five table
  // cards in the Master's order. The social-rented share
  // stands as its own labelled line with the tenure
  // figures (scope (d), repositioned by BUG-083), and
  // the section-level note — the bundle's own census
  // explainer, that the figures describe the whole
  // Census area — closes the block.
  const cards: ReportBlock[] = [];
  const ageCard = censusAgeCard(census);
  if (ageCard) cards.push(ageCard);
  const tablesByCode = new Map(census.tables.map((table) => [table.code, table]));
  for (const code of CENSUS_GRID_ORDER) {
    const table = tablesByCode.get(code);
    if (table) cards.push(censusBarsBlock(table));
  }
  for (const table of census.tables) {
    if (table.code !== "ts007a" && !CENSUS_GRID_ORDER.includes(table.code))
      cards.push(censusBarsBlock(table));
  }
  if (cards.length > 0) {
    blocks.push({ type: "chartGrid", cards });
  }
  // The social-rented line stands with the tenure
  // figures it belongs to (BUG-083): up beside the grid
  // whose tenure card it reads from, its lead label
  // bold like every other labelled line — and the
  // section's closing note closes the block, after it.
  if (census.socialRented) {
    blocks.push({
      type: "richList",
      items: [
        [
          boldSeg("Social rented homes:"),
          seg(
            ` ${count(census.socialRented.count)} of ${count(census.socialRented.total)} households in the area (${census.socialRented.pct} percent).`,
          ),
        ],
      ],
    });
  }
  if (cards.length > 0) blocks.push({ type: "note", text: census.explainer });

  // Benefits — the wider area. The D5 guardrails ride
  // with it: exactly as published with the source date,
  // a neutral label, no colour, score or verdict, and
  // never in the short version, the headlines or the
  // pills — the one bulleted list here and nowhere else
  // (the list form is BUG-136's; the guardrails are
  // unchanged). (The block
  // stood at the end of Section 4 until the print-check
  // regrouping, item 14; its bases stay explained in the
  // report — no check page covers benefits, and item 20's
  // audit names that plainly rather than deferring to a
  // page that does not exist.)
  const benefits = sections.benefits;
  blocks.push({ type: "sub", text: "Benefits — the wider area" });
  if (benefits.line) blocks.push({ type: "line", text: benefits.line });
  // The block names its area and states its size up
  // front (BUG-084): the counts belong to the small
  // area this home sits in — its LSOA — and each count
  // below stands against that area's own total, in its
  // own line. No verdict language anywhere: counts
  // against totals, as published.
  if (benefits.bases) {
    blocks.push({
      type: "line",
      text: `These counts are for the small area this home sits in — its Lower Layer Super Output Area (LSOA). The area holds ${count(benefits.bases.residents)} residents and ${count(benefits.bases.households)} households (Census 2021).`,
    });
  }
  // The series' answers stand as one bulleted list
  // (BUG-136, founder ruling 22 Nov 2026): each served
  // figure a bullet, in series order — the block was
  // the one findings list in the report printing as
  // plain paragraphs. In the not-filed state the same
  // list carries the series' absence lines instead:
  // the findings list in its absence form (BUG-142).
  // The framing above stays prose — it introduces the
  // list; it is not a finding. A served series whose
  // bases are missing keeps its brain line, as a
  // bullet among the rest.
  const benefitFindings: string[] = [];
  for (const series of benefits.series) {
    if (series.state === "served" && series.count !== null && benefits.bases) {
      const month = series.monthLabel ? ` in ${series.monthLabel}` : "";
      if (series.series === "claimant_count") {
        benefitFindings.push(
          `The Claimant Count (claimants of unemployment-related benefits): ${count(series.count)} of ${count(benefits.bases.residents)} residents${month}${series.pctLine ? ` — ${series.pctLine}` : ""}.`,
        );
      } else if (series.series === "uc_people") {
        benefitFindings.push(
          `People on Universal Credit: ${count(series.count)} of ${count(benefits.bases.residents)} residents${month}.`,
        );
      } else {
        benefitFindings.push(
          `Households on Universal Credit: ${count(series.count)} of ${count(benefits.bases.households)} households${month}.`,
        );
      }
    } else if (series.line) {
      benefitFindings.push(series.line);
    }
  }
  if (benefitFindings.length > 0) blocks.push({ type: "list", items: benefitFindings });

  // Clean air zones and planning applications no longer
  // stand in this section (follow-up stack): the zones
  // moved into Section 4's air content (BUG-118) and the
  // planning hand-off into Section 7, directly after
  // Planning constraints & land (BUG-125) — each stands
  // with the content it belongs to, and this section's
  // link line no longer names their pages.

  return section(6, "The neighbourhood", blocks);
}

// ------------------------------------------------------------------
// Section 8 — Flood risk
// ------------------------------------------------------------------

// The two flood-map models (M8.3), built from the served
// flood bundle's maps sibling. A picture is built only
// where its layer's entry is non-null — the bundle itself
// nulls an entry whose shapes are not filed for the frame
// or whose frame holds no street lines we hold (the
// founder's ruling), so the report never draws a picture
// the data cannot stand behind; the section's existing
// not-filed and absence lines carry those cases in words.
// Captions compose from the bundle's own served lines:
// the layer's point line always; on the zones picture,
// where the point falls inside a zone but the rivers &
// sea likelihood is the Very low defended story, the
// rivers & sea line follows with the defences point the
// served bridge line makes (its full text prints in the
// defences sub-block below); where the home is clear of
// the shaded areas, the caption says the areas are
// mapped and this home sits outside them — the claim the
// served point state actually makes. (The M8.3 build's
// caption named the street as sitting outside them; the
// independent audit's Divergence 3: the served fact is
// the home POINT's state, not the street's whole
// geometry. Reworded on the founder's ruling of
// 20 Nov 2026.)
// Raster-identical thinning (BUG-170): the filed
// shapes project onto a 0.1-pixel grid, and real
// geometry carries runs of points the drawn picture
// cannot show — consecutive duplicates (a zero-length
// segment draws nothing) and points lying exactly on
// the segment between their neighbours (the segment
// a–c covers the point b precisely). Dropping both
// kinds leaves every drawn segment's endpoints and
// every filled region exactly as they were, so the
// rendered picture is unchanged point for point; only
// the path data shrinks. The collinearity test's
// epsilon sits far below the smallest true cross
// product the 0.1 grid can produce (0.01), so it
// catches only float noise around exact collinearity,
// never a real corner. No curve fitting, no tolerance
// simplification, no re-rounding: display fidelity is
// the filed fidelity, minus the invisible points.
export function thinProjectedPoints(
  points: { x: number; y: number }[],
): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last && last.x === point.x && last.y === point.y) continue;
    out.push(point);
    while (out.length >= 3) {
      const a = out[out.length - 3];
      const b = out[out.length - 2];
      const c = out[out.length - 1];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cross) < 1e-6) out.splice(out.length - 2, 1);
      else break;
    }
  }
  return out;
}

// A ring is thinned as a line, and a closing repeat of
// the first point drops: the path's Z closes the shape
// to the first point either way, so the filled region
// is identical.
export function thinProjectedRing(points: { x: number; y: number }[]): { x: number; y: number }[] {
  const thinned = thinProjectedPoints(points);
  if (thinned.length > 1) {
    const first = thinned[0];
    const last = thinned[thinned.length - 1];
    if (first.x === last.x && first.y === last.y) thinned.pop();
  }
  return thinned;
}

// BUG-479: Douglas-Peucker simplification of projected
// geometry at a sub-pixel tolerance. The baked sample
// body was ~6 MB, 99.4% of it inline SVG path data —
// the filed flood polygons and street lines carry
// thousands of vertices the drawn picture cannot show:
// long near-straight runs whose intermediate points sit
// a fraction of a pixel off the drawn line. Thinning
// (BUG-170) drops only exactly invisible points, so it
// leaves those runs whole. This pass drops every point
// whose removal moves the drawn line by at most the
// tolerance (0.5px at the 760px viewBox — invisible at
// the map's scale, and a hairline at a 2x display), and
// keeps every real corner: the picture is unchanged to
// the eye, and the path data shrinks by an order of
// magnitude on the filed networks' straight runs. The
// first and last points always stay, so a ring's anchor
// and a street's ends never move; the closing edge of a
// ring is the straight line the Z draws either way, so
// simplifying the open ring is exact for the closed
// shape. Distances are measured to the segment (not
// the infinite line), so a point past an end counts
// its distance to that end — the conservative side.
// Pure and deterministic: the same points always draw
// the same picture, and the PDF prints from the same
// model, so the two stay identical. It runs AFTER the
// thinning pass, never instead of it — the thinning
// tests pin exact behaviour this pass must not change.
export const SIMPLIFY_TOLERANCE_PX = 0.5;

export function simplifyProjectedPoints(
  points: { x: number; y: number }[],
  tolerance: number = SIMPLIFY_TOLERANCE_PX,
): { x: number; y: number }[] {
  if (points.length <= 2) return [...points];
  const tolSq = tolerance * tolerance;
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = true;
  keep[points.length - 1] = true;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop() as [number, number];
    const a = points[first];
    const b = points[last];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let maxDistSq = 0;
    let maxIndex = -1;
    for (let i = first + 1; i < last; i++) {
      const p = points[i];
      const px = p.x - a.x;
      const py = p.y - a.y;
      let distSq: number;
      if (lenSq === 0) {
        distSq = px * px + py * py;
      } else {
        const t = (px * dx + py * dy) / lenSq;
        if (t <= 0) distSq = px * px + py * py;
        else if (t >= 1) distSq = (p.x - b.x) * (p.x - b.x) + (p.y - b.y) * (p.y - b.y);
        else {
          const cross = px * dy - py * dx;
          distSq = (cross * cross) / lenSq;
        }
      }
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        maxIndex = i;
      }
    }
    if (maxIndex !== -1 && maxDistSq > tolSq) {
      keep[maxIndex] = true;
      stack.push([first, maxIndex], [maxIndex, last]);
    }
  }
  return points.filter((_, index) => keep[index]);
}

export function buildFloodMapModels(served: Extract<FloodBundle, { kind: "flood" }>["flood"]): {
  zones: ReportFloodMapModel | null;
  surfaceWater: ReportFloodMapModel | null;
} {
  const maps: FloodMaps = served.maps;
  const layerOf = (type: string) => served.layers.find((layer) => layer.layer === type) ?? null;
  const displayLabels = new Map<string, string>();
  for (const layer of served.layers) {
    if (layer.covering) displayLabels.set(layer.covering.label, layer.covering.displayLabel);
    for (const edge of layer.proximity) displayLabels.set(edge.label, edge.displayLabel);
  }
  // As the module round1: a hair below zero must not
  // reach the model as -0 (see the note there).
  const round1 = (n: number) => {
    const rounded = Math.round(n * 10) / 10;
    return rounded === 0 ? 0 : rounded;
  };
  // The projection (the Section 5 pattern): mile space —
  // eastings scaled by the cosine of the frame centre's
  // latitude — at ONE scale for both axes, fitted to the
  // card's height (the frame spans two miles), so a mile
  // east covers exactly the pixels a mile north does and
  // the picture's distances are true in every direction.
  // The frame's content centres on the pin: its east and
  // west edges land at x = 100 and x = 660. (The M8.3
  // build projected longitude across the card's full 760
  // width against latitude's 560, stretching east–west
  // by about 1.36× — the independent audit's Divergence
  // 1, corrected on the founder's ruling of 20 Nov 2026.)
  const centreLon = (maps.frame.west + maps.frame.east) / 2;
  const centreLat = (maps.frame.south + maps.frame.north) / 2;
  const milesPerDegLat = 69.0;
  const milesPerDegLon = 69.0 * Math.cos((centreLat * Math.PI) / 180);
  const pxPerMile = 560 / 2;
  const project = (lon: number, lat: number) => ({
    x: round1(380 + (lon - centreLon) * milesPerDegLon * pxPerMile),
    y: round1(280 - (lat - centreLat) * milesPerDegLat * pxPerMile),
  });
  const pathOf = (points: { x: number; y: number }[]) =>
    points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
  // The street lines, with their projected points kept
  // as builder locals (the home street's label reads
  // them below): the model carries the thinned path
  // data only (BUG-170) — BUG-479: simplified at a
  // sub-pixel tolerance after thinning, so the filed
  // network's straight runs collapse to their ends and
  // the drawn line moves by at most half a pixel.
  const streetLines = maps.streets.map((street) => {
    const points = street.points.map(([lon, lat]) => project(lon, lat));
    const homeStreet = maps.homeStreet;
    return {
      d: pathOf(simplifyProjectedPoints(thinProjectedPoints(points))),
      points,
      home:
        homeStreet !== null &&
        street.name === homeStreet.name &&
        street.points.length === homeStreet.points.length &&
        street.points[0]?.[0] === homeStreet.points[0]?.[0] &&
        street.points[0]?.[1] === homeStreet.points[0]?.[1],
      name: street.name,
    };
  });
  const streets = streetLines.map(({ d, home, name }) => ({ d, home, name }));
  const capitalise = (line: string) => line.charAt(0).toUpperCase() + line.slice(1);

  // The home street's label (the founder's ruling of
  // 20 Nov 2026, on the audit's Divergence 2): the sample
  // report's hand-made pictures name their streets; the
  // product names the HOME street only, along its own
  // line near the pin. The anchor sits on the line at an
  // arc distance from the point nearest the pin, on the
  // side where the street runs longer, so the centred
  // text clears the pin; it turns with the line's
  // direction there (never upside down) and lifts just
  // off the line — the sample label's placement.
  const homeStreetLabel = ((): ReportFloodMapModel["homeStreetLabel"] => {
    const homeLine = streetLines.find((s) => s.home);
    if (!homeLine || !homeLine.name || homeLine.points.length < 2) return null;
    const pts = homeLine.points;
    // Arc lengths along the drawn line.
    const cum = [0];
    for (let i = 1; i < pts.length; i++)
      cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
    const total = cum[cum.length - 1];
    if (total === 0) return null;
    // The point on the line nearest the pin, its arc
    // position, and the line's direction there.
    let best = { s: 0, x: pts[0].x, y: pts[0].y, ux: 1, uy: 0 };
    let bestD = Infinity;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t =
        len2 === 0 ? 0 : Math.max(0, Math.min(1, ((380 - a.x) * dx + (280 - a.y) * dy) / len2));
      const x = a.x + t * dx;
      const y = a.y + t * dy;
      const d = Math.hypot(380 - x, 280 - y);
      if (d < bestD) {
        const len = Math.sqrt(len2);
        bestD = d;
        best = {
          s: cum[i] + t * len,
          x,
          y,
          ux: len === 0 ? 1 : dx / len,
          uy: len === 0 ? 0 : dy / len,
        };
      }
    }
    // The point and direction at an arc position.
    const at = (s: number) => {
      const target = Math.max(0, Math.min(total, s));
      let i = 0;
      while (i < pts.length - 2 && cum[i + 1] < target) i++;
      const segLen = cum[i + 1] - cum[i];
      const t = segLen === 0 ? 0 : (target - cum[i]) / segLen;
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      return {
        x: a.x + t * dx,
        y: a.y + t * dy,
        ux: len === 0 ? 1 : dx / len,
        uy: len === 0 ? 0 : dy / len,
      };
    };
    const forwardRoom = total - best.s;
    const backwardRoom = best.s;
    const forward = forwardRoom >= backwardRoom;
    const room = forward ? forwardRoom : backwardRoom;
    let anchor: { x: number; y: number; ux: number; uy: number };
    if (room >= 55) {
      anchor = at(best.s + (forward ? 1 : -1) * Math.min(110, room));
    } else {
      // A stub of a street near the pin on both sides:
      // the label sits just past its farther end, along
      // the line — still clear of the pin.
      const end = at(forward ? total : 0);
      const push = forward ? 45 : -45;
      anchor = { x: end.x + end.ux * push, y: end.y + end.uy * push, ux: end.ux, uy: end.uy };
    }
    let angle = (Math.atan2(anchor.uy, anchor.ux) * 180) / Math.PI;
    if (angle > 90) angle -= 180;
    if (angle < -90) angle += 180;
    // Lift the baseline just off the line, on the upper
    // side of the text's direction (the sample's labels
    // sit above their street).
    const rad = (angle * Math.PI) / 180;
    const liftX = Math.sin(rad) * 9;
    const liftY = -Math.cos(rad) * 9;
    return {
      text: homeLine.name,
      x: round1(Math.max(60, Math.min(700, anchor.x + liftX))),
      y: round1(Math.max(24, Math.min(536, anchor.y + liftY))),
      angle: round1(angle),
    };
  })();

  const build = (
    entry: { polygons: FloodMapPolygonSet[] } | null,
    fills: Record<string, string>,
    weakestFirst: string[],
    title: string,
    layer: ServedFloodLayer | null,
    clearAreasLine: string,
  ): ReportFloodMapModel | null => {
    if (!entry || !layer) return null;
    const rank = (label: string) => {
      const idx = weakestFirst.indexOf(label);
      return idx === -1 ? weakestFirst.length : idx;
    };
    const shades = [...entry.polygons]
      .sort((a, b) => rank(a.label) - rank(b.label))
      .map((set) => {
        const polygons = set.polygons.map((polygon) =>
          polygon.map((ring) => ring.map(([lon, lat]) => project(lon, lat))),
        );
        return {
          label: set.label,
          displayLabel: displayLabels.get(set.label) ?? set.label,
          fill: fills[set.label] ?? "#C3D8EA",
          // The rings are thinned as they are drawn
          // (BUG-170): a ring whose filed form closes
          // by repeating its first point drops the
          // repeat — the Z closes the shape either way.
          // BUG-479: the thinned ring then simplifies
          // at a sub-pixel tolerance — the filed shapes'
          // near-straight runs collapse to their ends,
          // and the shaded region moves by at most half
          // a pixel.
          d: polygons
            .map((polygon) =>
              polygon
                .map((ring) => `${pathOf(simplifyProjectedPoints(thinProjectedRing(ring)))} Z`)
                .join(" "),
            )
            .join(" "),
          areas: polygons.length,
        };
      });
    const legend = [...shades]
      .sort((a, b) => rank(b.label) - rank(a.label))
      .map((shade) => ({ label: shade.displayLabel, fill: shade.fill }));
    const inside = layer.pointState === "inside" && layer.covering !== null;
    let caption: string;
    if (inside) {
      caption = `${capitalise(layer.line)}.`;
      if (layer.layer === "flood_zone") {
        const rofrs = layerOf("rofrs");
        if (
          rofrs &&
          rofrs.pointState === "inside" &&
          rofrs.covering?.displayLabel === "Very low" &&
          served.defences.bridgeLine !== null
        ) {
          caption += ` ${capitalise(rofrs.line)} — that likelihood already counts the flood defences in place and their condition.`;
        }
      }
    } else {
      caption = `${clearAreasLine}, and this home sits outside them. ${capitalise(layer.line)}.`;
    }
    const shadeSummary = shades
      .map(
        (shade) => `${shade.displayLabel} (${shade.areas} ${shade.areas === 1 ? "area" : "areas"})`,
      )
      .join(", ");
    const homeState = inside
      ? `sits inside ${layer.covering?.displayLabel ?? "a shaded area"}`
      : "sits outside every shaded area";
    return {
      title,
      width: 760,
      height: 560,
      homeX: 380,
      homeY: 280,
      streets,
      homeStreetLabel,
      shades,
      legend,
      caption,
      attribution: FLOOD_MAP_ATTRIBUTION,
      ariaLabel: `Flood map: ${title} around this postcode, drawn from the Environment Agency's filed shapes over OpenStreetMap street lines. ${maps.streets.length} street lines are drawn. Shaded: ${shadeSummary}. The home pin at the centre ${homeState}.${homeStreetLabel ? ` The home street, ${homeStreetLabel.text}, is labelled on the picture.` : ""}`,
    };
  };

  return {
    zones: build(
      maps.zones,
      FLOOD_ZONE_FILLS,
      ["FZ2", "FZ3"],
      "Flood zones for planning (rivers and the sea)",
      layerOf("flood_zone"),
      "The shaded areas in this picture are the mapped Flood Zone 2 and Flood Zone 3 areas around this postcode",
    ),
    surfaceWater: build(
      maps.surfaceWater,
      ROFSW_FILLS,
      ["Low", "Medium", "High"],
      "Flooding from surface water",
      layerOf("rofsw"),
      "The shaded areas in this picture are the mapped surface-water flood areas around this postcode",
    ),
  };
}

function warningBlocks(warnings: FloodLiveWarnings): ReportBlock[] {
  const blocks: ReportBlock[] = [];
  if (warnings.state === "warnings") {
    for (const warning of warnings.warnings) {
      blocks.push({ type: "sub", text: warning.line });
      // The warning's message is explanation-grade text:
      // it takes the note style, not body size (BUG-050(iii)).
      blocks.push({ type: "note", text: warning.message });
      blocks.push({ type: "note", text: `${warning.raisedLine}. ${warnings.attributionLine}` });
    }
    if (warnings.overflowLine) blocks.push({ type: "line", text: warnings.overflowLine });
    blocks.push({
      type: "lineLink",
      text: `Checked at ${warnings.checkedAt}.`,
      label: warnings.link.label,
      href: warnings.link.url,
    });
  } else if (warnings.state === "none") {
    // The named "No flood warning in force" line — a
    // checked finding, printed bold only on the format's
    // rule.
    if (warnings.line) blocks.push({ type: "boldLine", text: warnings.line });
  } else {
    if (warnings.line) blocks.push({ type: "line", text: warnings.line });
  }
  return blocks;
}

// The outside-band annual-chance notes (M8.11, carried
// in from the 18 Nov gap check): the rivers & sea form
// is built from the publisher's own Very-low definition
// (lib/flood.ts's pinned table, never retyped) — the
// same equivalence the results page's verdict row pins
// for this absence; the surface-water form is the
// sample's, the postcode appearing only in the extreme
// 1-in-1,000-year picture.
const FLOOD_ROFRS_ABSENCE_NOTE = `The Very low band means ${FLOOD_BAND_DEFINITIONS["Very low"]}.`;
const FLOOD_ROFSW_ABSENCE_NOTE =
  "This postcode appears only in the extreme 1-in-1,000-year surface-water picture.";

function section8(input: ReportInput): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const served = floodServed(input);
  if (!served) {
    const line = floodStateLine(input);
    if (line) blocks.push({ type: "line", text: line });
    return section(8, "Flood risk", blocks);
  }
  // The live-warnings block opens the section (scope (e)).
  if (served.liveWarnings) blocks.push(...warningBlocks(served.liveWarnings));
  // The two flood-map pictures (M8.3): each rides directly
  // under its own layer's words — the zones picture under
  // the flood-zone layer, the surface-water picture under
  // the surface-water layer — and exists only where the
  // bundle filed that layer's shapes for the frame.
  const floodMaps = buildFloodMapModels(served);
  // The three filed layers, never merged (D25). The
  // per-band proximity bullets no longer print (item 17):
  // the section keeps the home's own position line, the
  // pictures and the short basis note; what the bands are
  // and how the nearest-band distances are read is
  // explained on the flood-risk How-we-check page, which
  // Section 10 links. (The short version's flood bullets
  // are a different surface and keep their served form.)
  for (const layer of served.layers) {
    blocks.push({ type: "sub", text: layer.title });
    blocks.push({ type: "line", text: layer.line });
    if (layer.beyondLine) blocks.push({ type: "line", text: layer.beyondLine });
    blocks.push({ type: "note", text: layer.basisLine });
    // The outside-band annual-chance line (M8.11): a
    // home outside a layer's bands gains the plain
    // annual-chance explanation in the data's own words
    // beside its line — the Zone 1 definition the brain
    // serves on the remainder, and the two absence notes
    // above. Inside a band, the band's own line and the
    // basis note carry the figure, and the full band
    // definitions stand on the flood-risk How-we-check
    // page, as before.
    if (layer.layer === "flood_zone" && layer.pointState === "zone-1")
      blocks.push({
        type: "note",
        text: `${layer.remainder?.displayLabel ?? "Flood Zone 1"} is ${layer.remainder?.definition ?? FLOOD_ZONE_1_DEFINITION}.`,
      });
    if (layer.layer === "rofrs" && layer.pointState === "no-band-published")
      blocks.push({ type: "note", text: FLOOD_ROFRS_ABSENCE_NOTE });
    if (layer.layer === "rofsw" && layer.pointState === "below-lowest-band")
      blocks.push({ type: "note", text: FLOOD_ROFSW_ABSENCE_NOTE });
    if (layer.layer === "flood_zone" && floodMaps.zones)
      blocks.push({ type: "floodMap", map: floodMaps.zones });
    if (layer.layer === "rofsw" && floodMaps.surfaceWater)
      blocks.push({ type: "floodMap", map: floodMaps.surfaceWater });
  }
  // The recorded defences sub-block (scope (k)): the
  // second pass turns the condensed entry list into
  // per-type tables (BUG-099/100, below) — the type
  // stated once per type, the stretches grouped on
  // everything the table prints, the distance a plain
  // text fact with no colour pill.
  const defences = served.defences;
  blocks.push({ type: "sub", text: defences.title });
  if (defences.state === "served") {
    if (defences.caveat) blocks.push({ type: "line", text: defences.caveat });
    if (defences.bridgeLine) blocks.push({ type: "line", text: defences.bridgeLine });
    // The defences as tables (BUG-099/100): one table
    // per defence type, the type stated once as the
    // table's own sub-heading; each row one recorded
    // stretch group — watercourse, maintainer, the
    // count of recorded stretches the row stands for,
    // condition, design standard, and the distance as a
    // plain fact in a text cell, never a colour pill (a
    // near defence is not a warning, and a far one is
    // not a reassurance). Stretches identical in
    // everything the table prints — including the
    // distance it prints, at the report's one-decimal
    // precision — stand as one row carrying their
    // count; stretches that differ in any printed fact
    // stay separate rows. The standards' explanations
    // stand once, after the tables, in the small-print
    // treatment. (The register names almost no defence;
    // a filed name is not carried — the table's columns
    // are the founder's six.)
    const stripPrefix = (line: string | null, prefix: string) =>
      line === null ? "Not recorded" : line.startsWith(prefix) ? line.slice(prefix.length) : line;
    const byType = new Map<string, ServedFloodDefence[]>();
    for (const defence of defences.defences) {
      const type = defence.type ?? "Recorded flood defence";
      const list = byType.get(type) ?? [];
      list.push(defence);
      byType.set(type, list);
    }
    let designExplainer: string | null = null;
    let currentExplainer: string | null = null;
    for (const [type, typeDefences] of byType) {
      // Each type's heading is a layer-3 group heading
      // under the defences block's own layer-2 title
      // (heading audit A-B7): semibold sentence case,
      // no rule — the step down the parent/child pair
      // was missing.
      blocks.push({ type: "sub3", text: type });
      const groups = new Map<string, { defence: ServedFloodDefence; count: number }>();
      for (const defence of typeDefences) {
        const key = JSON.stringify([
          defence.watercourse,
          defence.maintainer,
          defence.condition,
          defence.designSop,
          defence.currentSop,
          formatMiles(defence.miles),
        ]);
        const existing = groups.get(key);
        if (existing) existing.count += 1;
        else groups.set(key, { defence, count: 1 });
      }
      const rows: string[][] = [];
      const subs: (string | null)[][] = [];
      for (const { defence, count: groupCount } of groups.values()) {
        rows.push([
          defence.watercourse ?? "Not recorded",
          sentence(defence.maintainer),
          String(groupCount),
          sentence(stripPrefix(defence.conditionLine, "condition: ")),
          sentence(stripPrefix(defence.designSopLine, "design standard: ")),
          `${formatMiles(defence.miles)} miles`,
        ]);
        subs.push([
          null,
          null,
          null,
          null,
          defence.currentSop !== null && defence.currentSop !== defence.designSop
            ? `Current standard: 1 in ${defence.currentSop}`
            : null,
          null,
        ]);
        if (!designExplainer && defence.designSopExplainer)
          designExplainer = defence.designSopExplainer;
        if (!currentExplainer && defence.currentSopExplainer)
          currentExplainer = defence.currentSopExplainer;
      }
      blocks.push({
        type: "table",
        head: [
          "Watercourse",
          "Maintainer",
          "Recorded stretches",
          "Condition",
          "Design standard",
          "Distance",
        ],
        rows,
        cellSubs: subs,
        align: ["left", "left", "right", "left", "left", "right"],
      });
    }
    if (designExplainer) blocks.push({ type: "note", text: designExplainer });
    if (currentExplainer) blocks.push({ type: "note", text: currentExplainer });
    if (defences.overflowLine) blocks.push({ type: "line", text: defences.overflowLine });
  } else if (defences.line) {
    blocks.push({
      type: defences.state === "none-within-radius" ? "boldLine" : "line",
      text: defences.line,
    });
  }
  // The climate outlook in its second-pass form
  // (BUG-101): the block leads with the plain short
  // answer for each layer — no band published for this
  // point under the scenario, in those words where that
  // is the answer — and the scenario specification, the
  // basis fence and the fuller caveats stand on the
  // flood-risk How-we-check page, which Section 10
  // links and which carries them in full. One
  // small-print line stays in the report: the Agency's
  // own caution. No line compares a scenario band with
  // a present-day band.
  const climate = served.climate;
  blocks.push({ type: "sub", text: climate.heading });
  for (const source of climate.sources) {
    if (source.pointState === "no-band-published") {
      const shortName = source.source === "rivers-sea" ? "Rivers and the sea" : "Surface water";
      blocks.push({
        type: "line",
        text: `${shortName}: no likelihood band is published for this point under the scenario.`,
      });
    } else {
      blocks.push({ type: "line", text: `${source.title}: ${source.line}` });
    }
  }
  blocks.push({ type: "note", text: climate.caveatLine });
  // BUG-128 (founder ruling 22 Nov 2026): the section no
  // longer closes with the served howWeCheck passage —
  // a full paragraph of small print at the old rendered
  // size. One short line stands in its place; the full
  // limits text (the postcode-point basis, the
  // no-past-flooding record, the insurers-and-lenders
  // boundary, the unknown-source shapes) lives on the
  // flood-risk How-we-check page, which this section's
  // link line names. The served passage itself is
  // untouched in the bundle.
  blocks.push({
    type: "note",
    text: "These answers describe the postcode point on the published maps, not the property itself — the full limits stand on the flood-risk How-we-check page, linked at the end of this section.",
  });
  return section(8, "Flood risk", blocks);
}

// ------------------------------------------------------------------
// Section 9 — Questions to ask the seller (M8.5)
// ------------------------------------------------------------------

// The question bank (founder-adopted prep, 20 Nov 2026):
// eleven hand-written blocks, each a fixed template whose
// only moving parts are named slots filled from figures
// the report already shows — never a new figure computed
// for the section, and a block whose slot figure is
// missing does not fire at all. Selection is a fixed rule
// set over the report's own facts and named states, in
// the priority order the blocks are evaluated below,
// capped at five. No AI generation anywhere.
//
// The guardrail (Business Case, absolute): seller
// questions are never drawn from the demographics or
// benefits figures — no block below reads the Census,
// IMD or benefits sections, and those facts trigger
// nothing. Data-coverage gaps (a layer not filed, a
// nation not covered) never become questions either: a
// gap becomes a question only where the seller holds the
// fact — the band, the lease, the floor area, the
// heating arrangement.
//
// The priority order is the samples' own: it reproduces
// both golden sets exactly (Exeter: flood, lease,
// heating, floor area, council tax; Birkdale: council
// tax, surface water, energy improvements, broadband,
// school places) and keeps the flood block Question 1
// whenever it fires — the standing cross-reference
// ("see Question 1") needs.

interface SellerQuestion {
  title: string;
  text: string;
}

const SELLER_QUESTION_CAP = 5;

const QUESTION_COUNT_WORDS = ["One", "Two", "Three", "Four", "Five"];

// The empty case: no sample carries it (every sample
// home raises five), so this line is new copy in the
// samples' voice, pinned here — a home whose results
// raised nothing still gets its section, with the honest
// line, rather than a silent blank.
export const SELLER_QUESTIONS_EMPTY_LINE =
  "Nothing in this home's results above raised a question that needs a seller's answer — every check was answered from the published sources.";

interface SellerContext {
  input: ReportInput;
  sections: AreaSections | null;
  homeCerts: ServedCertificate[];
  newestCert: ServedCertificate | null;
  flood: FloodServed | null;
}

function floodLayer(ctx: SellerContext, type: string): ServedFloodLayer | null {
  return ctx.flood?.layers.find((layer) => layer.layer === type) ?? null;
}

// (1) Flood risk and insurance — the planning map puts
// the home in Flood Zone 3 while the defended long-term
// check rates the risk Very low: the two tellings
// disagree, and only the seller can settle what the home
// has actually lived. The zone's display label is the
// slot; the "very low" is the trigger's own term.
function floodInsuranceQuestion(ctx: SellerContext): SellerQuestion | null {
  const zones = floodLayer(ctx, "flood_zone");
  const rivers = floodLayer(ctx, "rofrs");
  if (!zones || zones.pointState !== "inside" || zones.covering?.label !== "FZ3") return null;
  if (!rivers || rivers.pointState !== "inside" || rivers.covering?.displayLabel !== "Very low")
    return null;
  return {
    title: "Flood risk and insurance",
    text: `the planning map puts this postcode in ${zones.covering.displayLabel}, while the long-term check with the flood defences in place rates the risk very low — ask whether the home has ever flooded, whether buildings insurance has ever been refused, loaded or made subject to a flood excess, and what the current premium is.`,
  };
}

// (2) The lease — the home's latest recorded sale is
// leasehold. The figures that decide what the home costs
// to own are in no public source; the seller holds them.
function leaseQuestion(ctx: SellerContext): SellerQuestion | null {
  const { sold } = ctx.input;
  if (sold.kind !== "sold-prices" || "soldPrices" in sold || sold.rung !== 1) return null;
  if (sold.ownHistory[0]?.tenure !== "L") return null;
  return {
    title: "The lease",
    text: "this home is leasehold — ask how many years are left on the lease, what the ground rent is and how it reviews, and what the annual service charge is and what it covers. None of those figures are in the public sources checked for this report, and they decide what this home really costs to own.",
  };
}

// (3) Community heating — the home's newest certificate
// records a community scheme as its main heating (the
// register's own description, in the certificate's
// construction block). No slots: the sample's text is
// the whole block.
function communityHeatingQuestion(ctx: SellerContext): SellerQuestion | null {
  const heating = ctx.newestCert?.construction?.groups.find((group) => group.key === "mainHeating");
  if (!heating) return null;
  const described = heating.descriptions.join(" ").toLowerCase();
  if (!described.includes("community")) return null;
  return {
    title: "Community heating",
    text: "heating and hot water come from a community scheme — ask who runs it, what the unit rate and standing charge are, what the current household pays over a year, and whether any scheme repairs or price rises are planned.",
  };
}

// (4) Floor area — the home holds two or more
// certificates whose recorded floor areas disagree. The
// slots are the earliest and latest dated certificates'
// areas and years, both as filed; a certificate with no
// area or no date cannot stand in the sentence, so the
// block stays silent rather than guess.
function floorAreaQuestion(ctx: SellerContext): SellerQuestion | null {
  const dated = ctx.homeCerts
    .filter((cert) => cert.floorAreaSqM !== null && cert.registrationDate !== null)
    .sort((a, b) => (a.registrationDate ?? "").localeCompare(b.registrationDate ?? ""));
  if (dated.length < 2) return null;
  const first = dated[0];
  const last = dated[dated.length - 1];
  if (!first || !last || first.floorAreaSqM === last.floorAreaSqM) return null;
  return {
    title: "Floor area",
    text: `the two energy certificates disagree — ${first.floorAreaSqM} m² in ${(first.registrationDate ?? "").slice(0, 4)} and ${last.floorAreaSqM} m² in ${(last.registrationDate ?? "").slice(0, 4)} — ask the seller to confirm the home's actual internal area, and check the current certificate on GOV.UK.`,
  };
}

// (5) Council tax band — Section 7 serves the council's
// scale, and the home's own band is published in none of
// the sources checked: the reader is budgeting from the
// scale without the one figure that sets their bill.
// Fires only on the served state — a council whose
// charges are not filed yet is our gap, not a question,
// and the not-covered nations run different systems the
// sample's GOV.UK wording does not describe.
function councilTaxQuestion(ctx: SellerContext): SellerQuestion | null {
  if (!ctx.sections || ctx.sections.councilTax.state !== "served") return null;
  return {
    title: "Council tax band",
    text: "the band isn't published in the sources checked — ask the seller to confirm it, and check it against the GOV.UK council tax band service before you budget.",
  };
}

// (6) Planning applications — the planning section is a
// hand-off everywhere (D31), but where the hand-off
// serves a register link the reader can check
// applications themselves; the block fires only where
// the hand-off leaves them with no link at all
// (Scotland, Mid Ulster, an unknown nation), which is
// why no golden home triggers it. NO SAMPLE carries this
// block — the text is written in the samples' voice and
// pinned here for the founder's eye.
function planningQuestion(ctx: SellerContext): SellerQuestion | null {
  const planning = ctx.sections?.planningApplications;
  if (!planning || planning.state !== "handed-off" || planning.link !== null) return null;
  return {
    title: "Planning applications",
    text: "there is no register this report can link to for this area, and it holds no copy of any council's register — ask the seller whether any planning applications have been made for this home or the homes around it, and whether any work on the home was done with the planning consent it needed.",
  };
}

// (7) Estate charges and warranties — the home's newest
// certificate is the register's new-dwelling prediction:
// the register knows the home only as a new build, so
// its estate charges and builder's warranties are live
// questions. The slot is the prediction's year. (An
// assessed certificate — Birkdale's — means the home has
// been measured since it was built, and the block stays
// silent.)
function estateChargesQuestion(ctx: SellerContext): SellerQuestion | null {
  const cert = ctx.newestCert;
  if (!cert || !cert.predicted || !cert.registrationDate) return null;
  return {
    title: "Estate charges and warranties",
    text: `this is a ${cert.registrationDate.slice(0, 4)} new build on a modern estate — is there an annual estate or management charge, what does it cover, and are the builder's warranties still running with any snagging or defect claims still open?`,
  };
}

// (8) Surface water — the point itself is in no band,
// but a band is mapped near it: where the strongest
// nearby band is High or Medium, the sample's edge form
// (the band and its distance are the slots); where only
// the Low band — the extreme 1-in-1,000-year event — is
// mapped near, the sample's extreme-event form. A point
// inside a band is the flood conversation's graver case
// and no sample words it, so the block stays silent
// there rather than improvise.
function surfaceWaterQuestion(ctx: SellerContext): SellerQuestion | null {
  const layer = floodLayer(ctx, "rofsw");
  if (!layer || layer.pointState === "inside" || layer.pointState === "not-filed") return null;
  if (layer.proximity.length === 0) return null;
  const tail =
    "ask whether the street or the plot has ever flooded or held standing water in heavy rain, and whether drains or soakaways have ever been an issue.";
  const strongest = ["High", "Medium", "Low"]
    .map((label) => layer.proximity.find((edge) => edge.label === label))
    .find((edge) => edge !== undefined);
  if (!strongest) return null;
  if (strongest.label === "Low") {
    return {
      title: "Surface water",
      text: `the postcode is mapped only in the extreme 1-in-1,000-year surface-water event — ${tail}`,
    };
  }
  return {
    title: "Surface water",
    text: `the nearest ${strongest.label} surface-water band edge is ${formatMiles(strongest.miles)} miles from this home — ${tail}`,
  };
}

// (9) Energy improvements — the home's newest
// certificate publishes suggested steps. The saving slot
// is the steps' own typical savings added together (the
// sample's "about £34" is exactly that sum on Birkdale's
// certificate) — a step with no filed saving leaves a
// hole in the total, so the block stays silent. The lift
// slots are the certificate's band, rating and potential
// band, as filed.
function energyImprovementsQuestion(ctx: SellerContext): SellerQuestion | null {
  const cert = ctx.newestCert;
  const improvements = cert?.improvements;
  if (!cert || !improvements || improvements.state !== "served") return null;
  if (improvements.steps.length === 0) return null;
  if (improvements.steps.some((step) => step.typicalSavingPence === null)) return null;
  if (cert.band === null || cert.rating === null || cert.potentialBand === null) return null;
  const totalPence = improvements.steps.reduce(
    (sum, step) => sum + (step.typicalSavingPence ?? 0),
    0,
  );
  return {
    title: "Energy improvements",
    text: `the certificate's suggested steps would save about ${formatPounds(Math.round(totalPence / 100))} a year and lift the home from ${cert.band} (${cert.rating}) to ${cert.potentialBand} — ask which, if any, of those steps have already been done since the certificate was issued.`,
  };
}

// (10) Broadband at this house — Ofcom serves every
// premises in the postcode as gigabit-capable. The
// sample's hand-made lead claimed "full fibre"; the
// served data does not separate full fibre from other
// gigabit technologies (the broadband section's own
// explainer says so), so the template carries the served
// claim — gigabit-capable — and nothing stronger. The
// slot is the home's number, and only a plain house
// number carries the sample's "No." form.
function broadbandQuestion(ctx: SellerContext): SellerQuestion | null {
  const broadband = ctx.sections?.broadband;
  if (!broadband || broadband.state !== "served" || broadband.gigabitCapablePct !== 100)
    return null;
  const { resolution } = ctx.input;
  if (resolution.rung !== 1) return null;
  if (!resolution.address.paon) return null;
  const paon = resolution.address.paon.trim();
  if (!/^\d+[A-Za-z]?$/.test(paon)) return null;
  return {
    title: `Broadband at No. ${paon}`,
    text: "the postcode is gigabit-capable — ask which provider the current service uses and what speed is actually delivered at this house.",
  };
}

// (11) School places — a primary school stands within
// the check's radius. The distance slot is the nearest
// named primary's, as the report prints it; the council
// is named only as "the council" because the served
// directory names the district, and admissions belong to
// the county — a district name here would send the
// reader to the wrong desk. Where a selective secondary
// stands within the same radius, the sample's grammar
// tail follows, with the school's name as the slot.
function schoolPlacesQuestion(ctx: SellerContext): SellerQuestion | null {
  const primary = category(ctx.input.nearby, "schools-primary");
  if (!primary || primary.state !== "within" || primary.places.length === 0) return null;
  const nearest = primary.places[0];
  if (!nearest) return null;
  const secondary = category(ctx.input.nearby, "schools-secondary");
  const selective = secondary?.nearestSelective;
  const tail =
    selective && selective.miles <= 2 ? `, and note that ${selective.name} admits by test` : "";
  return {
    title: "School places",
    text: `living ${formatMiles(nearest.miles)} miles from the nearest primary school does not guarantee a place — check admissions and recent cut-off distances with the council and the schools directly${tail}.`,
  };
}

// The bank in priority order (see the header): the first
// five blocks that fire are the section's questions.
const SELLER_QUESTION_BANK: ((ctx: SellerContext) => SellerQuestion | null)[] = [
  floodInsuranceQuestion,
  leaseQuestion,
  communityHeatingQuestion,
  floorAreaQuestion,
  councilTaxQuestion,
  planningQuestion,
  estateChargesQuestion,
  surfaceWaterQuestion,
  energyImprovementsQuestion,
  broadbandQuestion,
  schoolPlacesQuestion,
];

function sellerQuestions(ctx: SellerContext): SellerQuestion[] {
  const fired: SellerQuestion[] = [];
  for (const block of SELLER_QUESTION_BANK) {
    const question = block(ctx);
    if (question) fired.push(question);
  }
  return fired.slice(0, SELLER_QUESTION_CAP);
}

function section9(input: ReportInput, homeCerts: ServedCertificate[]): ReportSectionView {
  const blocks: ReportBlock[] = [];
  // The questions belong to a home, not a postcode: a
  // whole-postcode report has no single seller to ask,
  // and the section stands empty there, as it did before
  // this step.
  if (input.resolution.rung === 1) {
    const ctx: SellerContext = {
      input,
      sections: areaSections(input),
      homeCerts,
      newestCert: newestCertificate(homeCerts),
      flood: floodServed(input),
    };
    const questions = sellerQuestions(ctx);
    if (questions.length > 0) {
      const word = QUESTION_COUNT_WORDS[questions.length - 1] ?? String(questions.length);
      blocks.push({
        type: "intro",
        text: `${word} question${questions.length === 1 ? "" : "s"} drawn from this home's own results above — the ${questions.length === 1 ? "point" : "points"} a viewing or a direct question can settle.`,
      });
      blocks.push({ type: "questions", items: questions });
    } else {
      blocks.push({ type: "line", text: SELLER_QUESTIONS_EMPTY_LINE });
    }
  }
  return section(9, "Questions to ask the seller", blocks);
}

// ------------------------------------------------------------------
// Section 10 — Sources, notes & disclaimers
// ------------------------------------------------------------------

// The Sources section's three outside destinations, named
// as constants so the outside-link registry (M8.7,
// lib/outside-links.ts) derives the robot's list from the
// very strings the report serves — never a second copy.
// The EPC destination is a per-certificate pattern: the
// fixed base is what the registry holds, and the robot
// checks the service behind it.
// The attribution statement HM Land Registry pins for users of
// Price Paid Data (its single-file download page), carried
// verbatim at the end of Section 10's Sold prices bullet —
// checked and conformed at the Price Paid national step
// (adopted prep, gap 10): the words did not stand in the report
// before that step.
export const PRICE_PAID_OGL_ATTRIBUTION =
  "Contains HM Land Registry data © Crown copyright and database right 2021. This data is licensed under the Open Government Licence v3.0.";

export const EPC_CERTIFICATE_URL_BASE =
  "https://find-energy-certificate.service.gov.uk/energy-certificate/";
export const LONG_TERM_FLOOD_RISK_URL =
  "https://check-long-term-flood-risk.service.gov.uk/postcode";
export const NOMIS_DATASET_URL_BASE = "https://www.nomisweb.co.uk/datasets/c2021";

function section10(input: ReportInput, cert: ServedCertificate | null): ReportSectionView {
  const blocks: ReportBlock[] = [];
  const sections = areaSections(input);
  const served = floodServed(input);
  const prepared = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(input.now);

  // Sources & dates, in the sample's form (BUG-051):
  // bold-named bullets stating what was checked and
  // linking the official record where one exists — not a
  // bare list of source lines. Each bullet composes from
  // the served bundle it names; a topic whose data did
  // not serve draws no bullet. Sections the sample does
  // not name still carry their source: the catch-all at
  // the end files each remaining section's served source
  // line under its topic name, so no checked source goes
  // unnamed in the closing section.
  blocks.push({ type: "sub", text: `Sources & dates — everything checked on ${prepared}` });
  const sources: ReportRichLine[] = [];
  // The sources the composed bullets below account for,
  // by line and by section key — the catch-all at the end
  // files only what is left, so no topic appears twice.
  const consumed = new Set<string>();
  const consumedKeys = new Set<keyof AreaSections>();
  const sourceItem = (name: string, body: ReportRichSegment[]) =>
    sources.push([boldSeg(name), seg(" — "), ...body]);
  const strippedSource = (line: string) => sentenceLine(line.replace(/^Source:\s*/, ""));

  if (cert && cert.certificateNumber) {
    sourceItem("Energy certificate", [
      seg(
        `GOV.UK Find an Energy Certificate, certificate ${cert.certificateNumber} for this address${cert.registrationDate ? `, registered ${formatFiledDate(cert.registrationDate)}` : ""}: `,
      ),
      {
        text: "view certificate",
        href: `${EPC_CERTIFICATE_URL_BASE}${cert.certificateNumber}`,
      },
      seg("."),
    ]);
  } else if (sections && sections.epc.sourceLine) {
    sourceItem("Energy certificates", [seg(strippedSource(sections.epc.sourceLine))]);
  }
  if (cert || (sections && sections.epc.sourceLine)) consumedKeys.add("epc");

  if (input.sold.kind === "sold-prices" && !("soldPrices" in input.sold)) {
    const soldBundle = input.sold;
    const median = soldBundle.median;
    if (median.state === "served" && median.value !== null) {
      const own =
        soldBundle.rung === 1 && soldBundle.ownHistory.length > 0
          ? `, including this home (${formatPounds(soldBundle.ownHistory[0].price)}, ${formatShortFiledDate(soldBundle.ownHistory[0].date)})`
          : "";
      sourceItem("Sold prices", [
        seg(
          `HM Land Registry Price Paid data for postcode ${soldBundle.postcode}: the median (${formatPounds(median.value)}) in Section 2 is the postcode category A median, calculated from the ${count(median.counted)} counted sales${
            median.spanFrom && median.spanTo
              ? ` spanning ${formatShortFiledDate(median.spanFrom)} to ${formatShortFiledDate(median.spanTo)}`
              : ""
          }${own}. Land Registry data typically lags by around two months. ${PRICE_PAID_OGL_ATTRIBUTION}`,
        ),
      ]);
    } else {
      sourceItem("Sold prices", [
        seg(`${strippedSource(soldBundle.sourceLine)} ${PRICE_PAID_OGL_ATTRIBUTION}`),
      ]);
    }
  }

  if (input.crime.kind === "crime" && input.crime.crime.state === "served") {
    const crimeServed = input.crime.crime;
    sourceItem("Crime", [
      seg(
        `Police.uk street-level data, ${monthLabel(crimeServed.windowFrom)} to ${monthLabel(crimeServed.windowTo)}, within 1 mile of this postcode: ${count(crimeServed.total)} incidents. Monthly counts: ${crimeServed.months.map((m) => `${monthName(m.month).slice(0, 3)} ${count(m.count)}`).join(", ")}.`,
      ),
      ...(crimeServed.perHead && crimeServed.englandFigure
        ? [
            seg(
              ` The per-1,000-residents figures (${per1000Text(crimeServed.perHead.per1000)} here; ${per1000Text(crimeServed.englandFigure.englandPer1000)} across England) are built from Census populations.`,
            ),
          ]
        : []),
    ]);
  }

  if (input.nearby.kind === "distances") {
    sourceItem("Schools", [
      seg(
        "Department for Education school data and Ofsted reports, as filed for the schools named in Section 3.",
      ),
    ]);
  }

  if (served) {
    sourceItem("Flood check", [
      seg(
        "findings in Section 8 are from checking Environment Agency flood data. This report does not include Environment Agency flood maps. Check flood risk, including the actual flood maps, at the ",
      ),
      {
        text: "GOV.UK long-term flood risk service",
        href: LONG_TERM_FLOOD_RISK_URL,
      },
      seg("."),
    ]);
  }

  if (sections && sections.councilTax.state === "served") {
    const tax = sections.councilTax;
    const bandD = tax.bands.find((band) => band.band === "D");
    sourceItem("Council tax", [
      seg(
        `${tax.authority ? `${tax.authority} ` : ""}council tax${tax.taxYear ? `, ${tax.taxYear}` : ""}. The A–H table in Section 7 is derived from the Band D figure by the statutory ratios and is labelled as derived wherever it appears.${bandD ? ` Band D is ${bandD.labelPence} a year (${bandD.monthlyLabelPence} a month).` : ""}`,
      ),
    ]);
    consumedKeys.add("councilTax");
  }

  if (sections && sections.census.state === "served") {
    const census = sections.census;
    const tableLinks: ReportRichSegment[] = [];
    for (const code of CENSUS_GRID_ORDER) {
      const table = census.tables.find((t) => t.code === code);
      if (!table) continue;
      if (tableLinks.length > 0) tableLinks.push(seg(", "));
      const unit = CENSUS_COUNT_UNITS[code] ?? (code === "ts054" ? "households" : "counted");
      tableLinks.push({
        text: `${code.toUpperCase()} ${table.title} (${count(table.total)} ${unit})`,
        href: `${NOMIS_DATASET_URL_BASE}${code}`,
      });
    }
    sourceItem("Area & Census 2021", [
      seg(
        `ONS Census 2021 (Census Day 21 March 2021) for MSOA ${census.msoaName}, via Nomis${tableLinks.length > 0 ? ": " : "."}`,
      ),
      ...tableLinks,
      ...(tableLinks.length > 0
        ? [seg(". Percentages in Section 6 are calculated from those published counts.")]
        : []),
    ]);
    consumedKeys.add("census");
  }

  const chargers = category(input.nearby, "ev-chargers");
  if (chargers && chargers.places.length > 0) {
    sourceItem("EV chargers", [
      seg("Open Charge Map and operator listings for the chargers named in Section 7."),
    ]);
  }

  if (sections) {
    const parts: string[] = [];
    if (sections.air.state === "served" && sections.air.year !== null) {
      parts.push(
        `Defra modelled background air quality, ${sections.air.year} (Section 4), with UK legal limits and WHO 2021 guidelines as yardsticks`,
      );
      consumedKeys.add("air");
    }
    if (sections.noise.line) {
      parts.push("modelled noise bands (Section 4)");
      consumedKeys.add("noise");
    }
    if (sections.broadband.state === "served") {
      parts.push("Ofcom Connected Nations (Section 7)");
      consumedKeys.add("broadband");
    }
    if (sections.benefits.line) {
      parts.push(
        "claimant count and Universal Credit figures via Stat-Xplore and Nomis (Section 6)",
      );
      consumedKeys.add("benefits");
    }
    if (parts.length > 0)
      sourceItem("Air, noise, broadband & benefits", [seg(`${parts.join("; ")}`)]);
  }

  // The catch-all: every remaining served source line,
  // under its topic name.
  if (input.sold.kind === "sold-prices" && !("soldPrices" in input.sold))
    consumed.add(input.sold.sourceLine);
  if (input.crime.kind === "crime" && input.crime.crime.state === "served")
    consumed.add(input.crime.crime.sourceLine ?? "");
  if (served) for (const layer of served.layers) consumed.add(layer.sourceLine ?? "");
  const topicNames: Partial<Record<keyof AreaSections, string>> = {
    epc: "Energy certificates",
    councilTax: "Council tax",
    census: "Area & Census 2021",
    air: "Air quality",
    noise: "Noise",
    benefits: "Benefits",
    broadband: "Broadband",
    solar: "Solar potential",
    mobile: "Mobile coverage",
    planningApplications: "Planning",
    constraints: "Planning constraints & land",
    heritage: "Listed buildings & heritage",
    nature: "Nature & protected areas",
    chargingZones: "Clean air zones & driving charges",
    imd: "Deprivation",
    buildingSafety: "Building safety",
    // Present only while the company-ownership flag is on
    // (M8.9): the block's own source files here like every
    // other section's.
    companyOwnership: "Company ownership",
  };
  if (sections) {
    for (const key of Object.keys(sections) as (keyof AreaSections)[]) {
      const value = sections[key] as { sourceLine?: string | null } | undefined;
      if (!value || typeof value !== "object" || !value.sourceLine) continue;
      if (consumedKeys.has(key)) continue;
      if (consumed.has(value.sourceLine)) continue;
      consumed.add(value.sourceLine);
      sourceItem(topicNames[key] ?? "Source", [seg(strippedSource(value.sourceLine))]);
    }
  }
  if (served && served.defences.sourceLine && !consumed.has(served.defences.sourceLine)) {
    sourceItem("Flood defences", [seg(strippedSource(served.defences.sourceLine))]);
  }
  if (sources.length > 0) blocks.push({ type: "richList", items: sources });

  // How to read this report: the sample's bold lead-ins,
  // the standing explanations in their composed form.
  blocks.push({ type: "sub", text: "How to read this report" });
  const howToRead: ReportRichLine[] = [];
  if (input.nearby.kind === "distances") {
    // BUG-211: the straight-line explanation lives once
    // in How We Check, never on the report — the basis
    // clause and the "always shorter" sentence are
    // gone; the precision clause stands.
    howToRead.push([
      boldSeg("Distances"),
      seg(
        " are shown to one decimal place, unless a line says otherwise (for example, a road distance or a walking time).",
      ),
    ]);
  }
  howToRead.push([
    boldSeg("Sold prices nearby"),
    seg(
      " summarise recorded sales. They are not a valuation of this home and make no claim about what it is worth. A median is only shown where there are enough counted sales to draw on.",
    ),
  ]);
  howToRead.push([
    boldSeg("Modelled figures"),
    seg(
      " — air quality, noise and solar potential are modelled estimates for the area, clearly labelled as modelled wherever they appear. They are not measurements taken at this address.",
    ),
  ]);
  if (sections && sections.census.state === "served") {
    howToRead.push([
      boldSeg("Census 2021 charts (Section 6):"),
      seg(
        ` the tables describe the whole Census area${sections.census.msoaName ? ` — MSOA ${sections.census.msoaName}` : ""} — not this street or this house. They are the counts and percentages the ONS published from Census Day, 21 March 2021, shown as facts only: no score, rating or verdict is added. Totals differ very slightly between Census tables because the ONS applies small disclosure-control adjustments to each table.`,
      ),
    ]);
  }
  howToRead.push([
    boldSeg("Flood:"),
    seg(
      " flood zones and surface-water maps are two pictures, plus the flood-defences record, and are never merged into a single answer. Flood boundaries follow the lie of the land and can change within a single street — always confirm the position for the building itself on the GOV.UK long-term flood risk service before you commit. Live flood warnings are fetched at the moment a check is run and are never stored.",
    ),
  ]);
  howToRead.push([
    boldSeg("Planning:"),
    seg(
      " there is no national dataset of planning applications, so this report hands you to the council's own planning register rather than listing applications.",
    ),
  ]);
  blocks.push({ type: "richList", items: howToRead });

  // The check explanations, named for the whole report
  // (the M7.12 discharge): every How-we-check page this
  // report's checks rest on.
  const allLinks: { label: string; href: string }[] = [];
  for (const number of Object.keys(REPORT_SECTION_CHECK_LINKS)) {
    for (const href of REPORT_SECTION_CHECK_LINKS[Number(number)]) {
      if (!allLinks.some((link) => link.href === href))
        allLinks.push({ label: CHECK_PAGES[href].name, href });
    }
  }
  blocks.push({ type: "sub", text: "How we check" });
  blocks.push({ type: "links", links: allLinks });

  // Disclaimers, in the sample's form (BUG-051): bold
  // lead-ins, the sample's six bullets — School places
  // (carrying the catchment block's first sentence
  // verbatim — "We hold no catchment boundaries, so we
  // cannot say whether this home is in or out for any
  // school" — folded in from Section 3 by BUG-050(ii);
  // the block's remaining sentence duplicates the
  // bullet's own check-the-council wording, and its link
  // stands below the list), Health services, Pets, Crime,
  // Why the period ends, and the standing D9 general
  // wording, verbatim under its lead.
  blocks.push({ type: "sub", text: "Disclaimers" });
  const disclaimers: ReportRichLine[] = [
    [
      boldSeg("School places:"),
      seg(
        " this report cannot tell you whether this home would get a school place. No national catchment map exists, living near a school does not guarantee a place, and cut-off distances change every year. Check the council and school admissions pages. We hold no catchment boundaries, so we cannot say whether this home is in or out for any school.",
      ),
    ],
  ];
  // The served schoolDeadlines line, verbatim (scope (j)).
  if (input.nearby.kind === "distances" && input.nearby.schoolDeadlines) {
    disclaimers.push([seg(input.nearby.schoolDeadlines.line)]);
  }
  disclaimers.push(
    [
      boldSeg("Health services:"),
      seg(
        " GP lists and NHS dentist places open and close. This report shows distance only — check whether a practice is accepting new patients, and phone to confirm, before you move. Where a Care Quality Commission rating is published for a service, it is shown as the CQC published it; dentists are not CQC-rated, so no rating is shown for them.",
      ),
    ],
    [
      boldSeg("Pets:"),
      seg(
        " vet, pet-shop and pet-boarding locations come from OpenStreetMap and the filed data, and may be incomplete. Use the RCVS “Find a Vet” register to confirm the full local list.",
      ),
    ],
    [
      boldSeg("Crime:"),
      seg(
        " Police.uk anonymises each incident to a nearby street, so the counts in Section 4 cover the streets within 1 mile of this postcode, not this house. The figures are counts only — this report offers no view on whether an area is “safe” or “unsafe”, and draws no trend from the monthly counts.",
      ),
    ],
  );
  if (input.crime.kind === "crime" && input.crime.crime.state === "served") {
    const windowEnd = monthLabel(input.crime.crime.windowTo);
    disclaimers.push([
      boldSeg(`Why the period ends in ${windowEnd}:`),
      seg(
        ` Police.uk publishes street-level crime in arrears, about six weeks behind. When this report was prepared on ${prepared}, ${windowEnd} was the latest month published — later figures do not exist yet in the source, so the last 12 complete published months are used.`,
      ),
    ]);
  }
  disclaimers.push([boldSeg("General:"), seg(` ${REPORT_DISCLAIMER_D9}`)]);
  blocks.push({ type: "richList", items: disclaimers });
  // The catchment block's link, beside the disclaimer it
  // belongs to (moved with the block, BUG-050(ii)).
  blocks.push({
    type: "lineLink",
    text: "",
    label: CATCHMENT_LINK.label,
    href: CATCHMENT_LINK.url,
  });
  return { number: 10, title: "Sources, notes & disclaimers", blocks };
}

// ------------------------------------------------------------------
// The builder — the one snapshot source (see the header)
// ------------------------------------------------------------------

// The standalone-line capitalisation pass (print-check
// items 9, 15 and 15b; BUG-065 generalised from its named
// instances to a rule of the whole report): EVERY line
// that stands alone in the report — a section line, a
// bullet, a note, a caption, a sub-heading — begins with
// a capital letter. The brains compose many of their
// lines as lowercase fragments for their labelled
// contexts elsewhere; most section builders already
// sentence-case the lines they lift, but not all, and a
// missed one is exactly the inconsistency the founder's
// print check kept finding. So the rule is enforced
// here, once, over the finished view: only a line's
// first letter can change; its words never do.
//
// What is NOT a standalone line, and is left untouched:
// a row's detail and extra lines (fragments that belong
// to their row), a tile's value and sub (display
// fragments under a label), a seller question's text
// (the continuation of its title, in the samples' own
// form), table cells and bar labels (data, not lines),
// and link labels. A test pins the rule over a rendered
// report (item 15b).
function capitaliseBlock(block: ReportBlock): void {
  switch (block.type) {
    case "intro":
    case "line":
    case "boldLine":
    case "note":
    case "sub":
      block.text = sentence(block.text);
      break;
    case "list":
      block.items = block.items.map((item) => sentence(item));
      break;
    case "richList":
      block.items = block.items.map((line) =>
        line.length > 0 ? [{ ...line[0], text: sentence(line[0].text) }, ...line.slice(1)] : line,
      );
      break;
    case "table":
      if (block.caption) block.caption = sentence(block.caption);
      break;
    case "bars":
    case "statTile":
      block.caption = sentence(block.caption);
      break;
    case "chartGrid":
      for (const card of block.cards) capitaliseBlock(card);
      break;
    case "dotPlot":
      block.plot.caption = sentence(block.plot.caption);
      break;
    case "monthChart":
      block.chart.caption = sentence(block.chart.caption);
      break;
    case "map":
      block.map.caption = sentence(block.map.caption);
      break;
    case "floodMap":
      block.map.caption = sentence(block.map.caption);
      break;
    default:
      break;
  }
}

function capitaliseStandaloneLines(view: ReportView): void {
  if (view.shortVersion) {
    for (const group of view.shortVersion.groups) {
      group.lines = group.lines.map((line) =>
        line.length > 0 ? [{ ...line[0], text: sentence(line[0].text) }, ...line.slice(1)] : line,
      );
    }
  }
  for (const viewSection of view.sections) {
    for (const block of viewSection.blocks) capitaliseBlock(block);
  }
}

// The sentence-finishing pass (BUG-090): every printed
// sentence ends with its full stop. Brain lines lifted
// raw into line, note and caption slots — bypassing the
// sentenceLine composition — can end mid-air; this pass
// closes them, once, over the finished view, on the
// same standalone set the capitalisation pass covers.
// A line already ending in terminal punctuation is
// untouched; a line ending in a colon, a comma or a
// dash is a lead-in or a fragment by design and is
// left; headings, table cells, tile fragments and the
// seller questions are not sentences and stay outside,
// exactly as they sit outside the capitalisation pass.
// A rich line is finished on its last segment, and only
// where that segment is not a link (a Sources line
// closes with its own composed stop after its links).
function finishSentence(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed === "") return text;
  if (/[.!?…]$/.test(trimmed)) return text;
  const last = trimmed.charAt(trimmed.length - 1);
  if (/[A-Za-z0-9)%²³]$/.test(last) || last === "”" || last === '"') return `${trimmed}.`;
  return text;
}

function finishRichLine(line: ReportRichLine): ReportRichLine {
  if (line.length === 0) return line;
  const last = line[line.length - 1];
  if (last.href) return line;
  return [...line.slice(0, -1), { ...last, text: finishSentence(last.text) }];
}

function finishBlock(block: ReportBlock): void {
  switch (block.type) {
    case "intro":
    case "line":
    case "boldLine":
    case "note":
      block.text = finishSentence(block.text);
      break;
    case "list":
      block.items = block.items.map((item) => finishSentence(item));
      break;
    case "richList":
      block.items = block.items.map((line) => finishRichLine(line));
      break;
    case "table":
      if (block.caption) block.caption = finishSentence(block.caption);
      break;
    case "bars":
    case "statTile":
      block.caption = finishSentence(block.caption);
      break;
    case "chartGrid":
      for (const card of block.cards) finishBlock(card);
      break;
    case "dotPlot":
      block.plot.caption = finishSentence(block.plot.caption);
      break;
    case "monthChart":
      block.chart.caption = finishSentence(block.chart.caption);
      break;
    case "map":
      block.map.caption = finishSentence(block.map.caption);
      break;
    case "floodMap":
      block.map.caption = finishSentence(block.map.caption);
      break;
    default:
      break;
  }
}

function finishStandaloneLines(view: ReportView): void {
  if (view.shortVersion) {
    for (const group of view.shortVersion.groups) {
      group.lines = group.lines.map((line) => finishRichLine(line));
    }
  }
  for (const viewSection of view.sections) {
    for (const block of viewSection.blocks) finishBlock(block);
  }
}

export function buildReportView(input: ReportInput): ReportView {
  const sections = areaSections(input);
  const cert = sections ? matchedCertificate(input.resolution, sections.epc.certificates) : null;
  const homeCerts = sections
    ? matchedCertificates(input.resolution, sections.epc.certificates)
    : [];
  const view: ReportView = {
    masthead: buildMasthead(input, cert),
    shortVersion: buildShortVersion(input, cert),
    sections: [
      section1(input, cert),
      section2(input),
      section3(input),
      section4(input),
      section5(input),
      section6(input),
      section7(input),
      section8(input),
      section9(input, homeCerts),
      section10(input, cert),
    ],
  };
  capitaliseStandaloneLines(view);
  finishStandaloneLines(view);
  return view;
}
