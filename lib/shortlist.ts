import { distanceBand, type DistanceBand, type DistanceFamily } from "./results";

// The shortlist (plan step M7.5, built to D40 with the gap
// check's four rulings of 17 Nov 2026). Everything about the
// list that is not tied to one component lives here, purely:
// the storage contract, the record logic (the soft limit of
// 3, order preservation), the comparison's construction from
// saved snapshots, and the browser-storage access the client
// islands call. No brain is read here and nothing is fetched:
// a card is a SNAPSHOT of the facts exactly as rendered when
// the home was saved (ruling 3), and /shortlist renders
// purely from what this module reads back.
//
// BUG-309 (25 Nov 2026) — the one exception to ruling 3:
// a snapshot that cannot render completely (isStaleShortlistCard
// below) is refreshed from the current check data through
// /api/shortlist-card and replaced in storage, in place —
// same order, same savedAt, only the facts update. A snapshot
// that renders completely is never re-derived: what the
// visitor saved is what the page shows.
//
// The shortlist is 3 homes for everyone, paid or free
// (founder's ruling, 17 Nov 2026): the earlier sketch of a
// fuller comparison for report-holders (up to 10 homes)
// was dropped the same evening — the £4.99 buys the
// report's depth, never more shortlist slots, and M9.6
// builds no entitlement and no wider comparison.

// ------------------------------------------------------------------
// The storage contract (fold-in 1 — pinned now as the Phase 2
// contract). One versioned localStorage key on the site
// origin. localStorage is the only mechanism consistent
// with the design's privacy line ("nothing about which homes
// someone is considering is stored on any server"): it is
// never transmitted, needs no account, and survives browser
// restarts. Phase 2 sharing is an extension-brokered sync
// against this record — the extension works on portal
// origins and cannot literally read this origin's storage,
// so D40's "same list" is a user-truth delivered by that
// sync, never a storage-truth.
// ------------------------------------------------------------------

export const SHORTLIST_STORAGE_KEY = "cmnh-shortlist-v1";
export const SHORTLIST_LIMIT = 3;

// The same-tab update signal: the cross-tab `storage` event
// does not fire in the tab that made the change, so every
// write through this module also dispatches this event and
// every island subscribes to both.
export const SHORTLIST_UPDATED_EVENT = "cmnh:shortlist-updated";

// ------------------------------------------------------------------
// Pinned wording. The empty state is the Final Design's
// Section 4B standard verbatim. The full line is BUG-483
// Variant A (13 Dec 2026): tapping add with 3 saved shows
// this line in an amber notice box under the buy bar — the
// button is gone from its slot, nothing opens. The pointer
// wording survives only as the render for cards saved
// before the same evening's ruling put real flood and
// crime figures in the cells (see ShortlistCell below).
// The remaining lines are composed at this step and pinned
// here so no component invents its own.
// ------------------------------------------------------------------

export const SHORTLIST_LEAD_LINE =
  "Nothing about which homes you are considering is stored on any server.";
export const SHORTLIST_EMPTY_HEADING = "Your shortlist is empty";
export const SHORTLIST_EMPTY_LINE =
  "No homes have been saved yet, so there is nothing to compare. Homes you save are kept only in this browser. Next step: check a postcode on the website, or open a listing and tap 'Shortlist this home' — saved homes will appear here.";
export const SHORTLIST_KEPT_LINE = "Homes you save are kept only in this browser.";
export const SHORTLIST_UNAVAILABLE_LINE =
  "Your shortlist is kept in this browser, but this browser is not allowing storage right now — so saved homes can't be kept or shown here.";
export const SHORTLIST_FULL_LINE =
  "Your shortlist is full — this home wasn't saved. Remove one to save it.";
// BUG-318: the district save's fetch failure — the
// card could not be derived just now. The button stays
// so the visitor can try again.
export const SHORTLIST_SAVE_FAILED_LINE = "Could not save this area just now — try again.";
export const SEE_THIS_HOMES_CHECK = "See this home's check";
export const NOT_COVERED_LINE = "This check is not covered for this postcode.";
// The Air quality row's cell for a card saved before the
// row existed (BUG-164): the snapshot holds no air fact,
// and none is borrowed — the row says so, in the table's
// plain dress.
export const AIR_NOT_SAVED_LINE = "Air quality is not in this saved snapshot.";

/** The line a card saved before BUG-403 serves for the Noise row. */
export const NOISE_NOT_SAVED_LINE = "Noise is not in this saved snapshot.";

// ------------------------------------------------------------------
// The record shape (pinned in tests/shortlist.test.ts)
// ------------------------------------------------------------------

// One comparison cell. A distance cell carries the nearest
// place exactly as snapshotted (name + straight-line miles;
// the miles figure takes its colour from the row's family
// thresholds at render). A line cell carries a fact or a
// named state verbatim — a fact a rung does not serve
// renders its named state, never a borrowed figure
// (fold-in 7); flood and crime are line cells carrying the
// real bands and the real 12-month count (founder's
// ruling, 17 Nov 2026). A line cell may also carry a BAND
// (BUG-163): the pill verdict's colour for its fact,
// derived at assembly from lib/results.ts's own band
// functions — flood by floodPillBand, crime by
// crimePillBand over the calibration pair, air quality by
// airPillBand (BUG-164), noise by the D75 noise verdict
// (BUG-403, noisePillVerdict — the pill machinery, never
// a second threshold set) — and absent wherever the
// verdict cannot honestly be produced (a pre-calibration
// crime snapshot carries no rate pair, so its cell stays
// plain; no threshold is ever faked on the raw count). A
// pointer cell carries nothing and is LEGACY: only cards
// saved before that ruling hold one, and the renderer
// still honours the shape so a saved list is never
// dropped for its age — new assembly never produces one.
//
// A SEGMENTS cell (BUG-291, BUG-292, BUG-394): a line whose colour
// belongs to the VALUES, not the whole line — each segment
// is plain text or one banded value, so the labels stay
// plain while the figures take the pill's dress. The
// flood cell's two bands, the crime cell's verdict, the
// air cell's verdict and the noise cell's verdict are
// segments; every other row stays a plain line.
export type ShortlistSegment = { text: string; band?: DistanceBand };

export type ShortlistCell =
  | { kind: "distance"; name: string; miles: number }
  | { kind: "line"; text: string; band?: DistanceBand }
  | { kind: "segments"; segments: ShortlistSegment[] }
  | { kind: "pointer" };

export type ComparisonRowKey =
  | "primary"
  | "secondary"
  | "grammar"
  | "nursery"
  | "flood"
  | "crime"
  | "air"
  | "noise"
  | "gp"
  | "ae"
  | "station"
  | "vet"
  | "councilTax";

// The comparison's row set, pinned in tests. The ORDER is
// the D75 summary-pill priority order (founder's ruling,
// 17 Nov 2026): Flood and Crime lead, Air quality follows
// Crime (BUG-164's rank, founder ruling 22 Nov 2026),
// Noise follows Air quality (BUG-403's rank, founder
// ruling 28 Nov 2026), then the schools (grammar grouped
// with them — it is a row here though it is not a pill
// factor), A&E before GP, then Vet, Station and Nursery
// in their pill order; Council tax is not a pill factor
// at all and closes the table as a cost fact. The family is the M7.4
// distance-colour family for the row's miles figure
// (lib/results.ts's thresholds); rows without a family
// never carry a distance cell in a form that colours
// (flood's, crime's and air quality's cells are lines;
// council tax is a line). BUG-365: grammar takes the
// school family — its cell is a distance cell where a
// selective school files, so the row colours on the
// school bands exactly as the primary and secondary
// rows do.
export const COMPARISON_ROWS: {
  key: ComparisonRowKey;
  label: string;
  family: DistanceFamily | null;
}[] = [
  { key: "flood", label: "Flood", family: null },
  { key: "crime", label: "Crime — 12-month total", family: null },
  { key: "air", label: "Air quality", family: null },
  // BUG-403 (founder ruling 28 Nov 2026): Noise takes the
  // same fourth rank in the table as in the D75 strip —
  // after Air quality, ahead of the schools.
  { key: "noise", label: "Noise", family: null },
  { key: "primary", label: "Nearest primary", family: "school" },
  // Secondary and grammar rows colour on the
  // secondary lines (founder ruling, 13 Dec 2026):
  // green within two miles, orange to three, red
  // beyond — the same lines the split Secondary pill
  // colours by, so the table and the pill agree.
  { key: "secondary", label: "Nearest secondary", family: "school-secondary" },
  { key: "grammar", label: "Selective schools", family: "school-secondary" },
  { key: "ae", label: "Hospital with A&E", family: "hospital" },
  { key: "gp", label: "GP", family: "everyday" },
  { key: "vet", label: "Nearest vet", family: "everyday" },
  { key: "station", label: "Station", family: "everyday" },
  { key: "nursery", label: "Nursery", family: "school" },
  { key: "councilTax", label: "Council tax", family: null },
];

export interface ShortlistLastSale {
  price: number;
  // The sale date as filed (ISO); display forms derive from
  // it at render, never the other way round.
  date: string;
  // The register's property-type and tenure codes rendered
  // as the register's category names at assembly (see
  // lib/shortlist-card.ts); null where the filed sale
  // carries neither, and the line then omits the segment.
  typeLabel: string | null;
  tenureLabel: string | null;
}

export interface ShortlistCard {
  // The card's identity: rung 1 is postcode + home key;
  // rung 3 is the outward code (the `postcode` field carries
  // the outward code at rung 3 — the area is the identity).
  id: string;
  postcode: string;
  homeKey: string | null;
  rung: 1 | 3;
  scopeLabel: string;
  addressLine: string;
  // Rung 1 only: the home's own last sale as filed. Null
  // when the home has no recorded sale (its named state is
  // on the results page, not invented here).
  lastSale: ShortlistLastSale | null;
  // The card's headline facts line, composed at assembly
  // from what the results page rendered; null where no
  // headline fact serves.
  factsLine: string | null;
  comparison: Record<ComparisonRowKey, ShortlistCell>;
  // The save moment (ISO), stamped by the control that
  // writes the card — the snapshot's provenance.
  savedAt: string;
}

export interface ShortlistRecord {
  v: 1;
  // Saved order is the array order; the page renders it as
  // stored and never re-sorts.
  cards: ShortlistCard[];
}

export function emptyShortlistRecord(): ShortlistRecord {
  return { v: 1, cards: [] };
}

export function shortlistCardId(rung: 1 | 3, postcode: string, homeKey: string | null): string {
  return rung === 1 ? `r1:${postcode}:${homeKey ?? ""}` : `r3:${postcode}`;
}

// ------------------------------------------------------------------
// Display composition from a snapshot (deterministic — the
// same fields always compose the same lines, so what the
// visitor saved is what every surface shows)
// ------------------------------------------------------------------

const SHORT_MONTHS = [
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

function monthYear(iso: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return null;
  const month = SHORT_MONTHS[Number(match[2]) - 1];
  if (!month) return null;
  return `${month} ${match[1]}`;
}

function pounds(value: number): string {
  return `£${value.toLocaleString("en-GB")}`;
}

// The card's last-sale line, in the Final Design's card
// form: "£270,000 • Last sale, Jan 2014 • Maisonette,
// leasehold" — price, the sale's month and year, then the
// type and tenure as filed where the sale carries them.
export function cardLastSaleLine(card: ShortlistCard): string | null {
  const sale = card.lastSale;
  if (!sale) return null;
  const when = monthYear(sale.date);
  const parts = [pounds(sale.price), when ? `Last sale, ${when}` : "Last sale"];
  const kind: string[] = [];
  if (sale.typeLabel) kind.push(sale.typeLabel);
  if (sale.tenureLabel)
    kind.push(kind.length > 0 ? sale.tenureLabel.toLowerCase() : sale.tenureLabel);
  if (kind.length > 0) parts.push(kind.join(", "));
  return parts.join(" • ");
}

// The comparison column's header sale line, in the design's
// form: "£270,000 — last sale 2014". Null at rung 3 (its
// columns carry no last-sale header — fold-in 7) and where
// the home has no recorded sale.
export function comparisonSaleLine(card: ShortlistCard): string | null {
  const sale = card.lastSale;
  if (!sale) return null;
  const match = /^(\d{4})-/.exec(sale.date);
  if (!match) return null;
  return `${pounds(sale.price)} — last sale ${match[1]}`;
}

// ------------------------------------------------------------------
// The comparison's construction: a pure transpose of the
// saved snapshots into rows. No winner, no score, no ranking
// exists in this shape — the rows are the design's set and
// each column is one saved home in saved order.
// ------------------------------------------------------------------

export interface ComparisonView {
  columns: ShortlistCard[];
  rows: {
    key: ComparisonRowKey;
    label: string;
    family: DistanceFamily | null;
    cells: ShortlistCell[];
  }[];
}

export function buildComparison(cards: ShortlistCard[]): ComparisonView {
  return {
    columns: cards,
    rows: COMPARISON_ROWS.map((row) => ({
      key: row.key,
      label: row.label,
      family: row.family,
      cells: cards.map((card) => {
        const cell = card.comparison[row.key];
        if (cell !== undefined) return cell;
        // Only the Air quality and Noise rows can be
        // absent: a card saved before BUG-164 added the
        // air row holds no air cell, and a card saved
        // before BUG-403 holds no noise cell (isCard
        // below tolerates exactly those two gaps), and
        // the row serves its not-saved line for it
        // rather than dropping the card or borrowing a
        // figure.
        return {
          kind: "line",
          text: row.key === "noise" ? NOISE_NOT_SAVED_LINE : AIR_NOT_SAVED_LINE,
        };
      }),
    })),
  };
}

// BUG-189 (founder-found 23 Nov 2026): a card saved
// before the BUG-163/BUG-164 colour work stores its
// flood, crime and air line cells with no band, and the
// stored record is never rewritten (it is the visitor's
// own snapshot) — so where the snapshot's stored values
// still determine the pill's verdict on their own, the
// band is derived at display time, here, from the
// cell's own text. The derivation is deliberately
// narrow: it speaks only where EVERY state of the
// facts the snapshot does not hold gives the pill the
// same colour.
//   - Flood: the cell stores both layers' band words
//     ("Rivers & sea: X · Surface water: Y"). A Medium
//     or High word makes the pill red whatever the
//     planning zone says — the likelihood alone paints
//     red (floodPillBand), and a zone can only agree
//     or stand aside. But a Low worst word is orange
//     or red by the zone, and a Very-low pair is
//     green, orange or red by the zone — and the zone
//     is not in the snapshot, so those cells stay
//     plain rather than guess at it.
//   - Crime: the cell stores the count alone. The
//     verdict needs the calibration pair (the local
//     rate against England's), which no snapshot
//     stores — plain, as assembly has always held:
//     no threshold is ever faked on the raw count.
//   - Air quality: a card old enough to lack the band
//     holds no air cell at all (buildComparison serves
//     the not-saved line); a stored air cell already
//     carries the band its verdict produced, and a
//     bandless one is the verdict's honest "neither".
const LEGACY_FLOOD_CELL_TEXT =
  /^Rivers & sea: (Very low|Low|Medium|High) · Surface water: (Very low|Low|Medium|High)$/;

function derivedLegacyBand(rowKey: ComparisonRowKey, text: string): DistanceBand | null {
  if (rowKey !== "flood") return null;
  const match = LEGACY_FLOOD_CELL_TEXT.exec(text);
  if (!match) return null;
  return match[1] === "Medium" ||
    match[1] === "High" ||
    match[2] === "Medium" ||
    match[2] === "High"
    ? "red"
    : null;
}

// The colour a cell takes in the table (BUG-163, founder
// ruling 22 Nov 2026): the reports' own colour machinery,
// never a second set of thresholds. A distance cell takes
// its row family's band (lib/results.ts's distanceBand) —
// except GP: its family stands in the row table, but the
// product never colours a GP distance anywhere, so the
// table does not start. A line cell takes the band stored
// on it — but only STORED cards carry one: current
// assembly never produces a banded line (BUG-394 — the
// air cell's verdict is a segment now, as flood's and
// crime's already were), so the line arm exists for
// pre-colour-work snapshots (BUG-189, above) and any
// other stored banded line; every other line — council
// tax above all — stays plain, as does a legacy pointer.
export function comparisonCellBand(
  rowKey: ComparisonRowKey,
  family: DistanceFamily | null,
  cell: ShortlistCell,
): DistanceBand | null {
  if (cell.kind === "distance") {
    if (family === null || rowKey === "gp") return null;
    return distanceBand(family, cell.miles);
  }
  if (cell.kind === "line") return cell.band ?? derivedLegacyBand(rowKey, cell.text);
  return null;
}

// BUG-309: the staleness test — whether a saved
// snapshot predates the comparison's current shape and
// so renders incompletely from it. The markers are the
// defects a fresh derivation now repairs; each is a
// shape no current assembly produces, so a current card
// never trips one:
//   - any pointer cell: saved before the 17 Nov 2026
//     ruling put real flood/crime figures in the cells;
//   - a flood line in the legacy two-band text: the
//     pre-colour-work snapshot (BUG-189) — its bands
//     were never stored, and neither was the zone label;
//   - no air cell at all: saved before the row existed
//     (BUG-164);
//   - an air line in the figures-only text with a band:
//     saved before BUG-361 put the verdict words ahead
//     of the figures — the band is the verdict, so a
//     fresh derivation restores the words;
//   - an air line in the verdict-first text with a band:
//     saved after BUG-361 and before BUG-394 reshaped the
//     cell to segments — the whole "verdict · figures"
//     text would take the pill's colour; a fresh
//     derivation restores the verdict-only colour;
//   - a grammar line in the old lowercase form: saved
//     before BUG-313 capitalised the composed line;
//   - a grammar line in the capitalised selective
//     sentence: saved before BUG-365 put the distance
//     pill on the row — current assembly never produces
//     that sentence as a line cell (a selective school
//     files as a distance cell; no selective school files
//     as the category's own line).
//   - a nursery line carrying the register line: saved
//     before BUG-392/393 — current assembly never
//     produces it (a nearest files as a distance cell, no
//     nearest files as a dash); a fresh derivation
//     restores the named nearest or the dash.
//   - rung 3 only: the BUG-301 signature — the nearby
//     reason repeated on the seven governed rows.
// Deliberately NOT markers: a plain-line crime cell
// (current assembly legitimately produces it where the
// calibration pair is missing) and a missing price line
// (a home with no recorded sale legitimately has none) —
// a refresh the other markers trigger restores the price
// line where one serves. A bandless figures-only air line
// is not a marker either (BUG-361): the snapshot carries
// no band to derive a verdict from, and no threshold is
// ever faked on the raw figures.
export function isStaleShortlistCard(card: ShortlistCard): boolean {
  const comparison = card.comparison;
  if (COMPARISON_ROWS.some((row) => comparison[row.key]?.kind === "pointer")) return true;
  const flood = comparison.flood;
  if (flood?.kind === "line" && LEGACY_FLOOD_CELL_TEXT.test(flood.text)) return true;
  if (comparison.air === undefined) return true;
  // BUG-403: a card saved before the Noise row existed
  // holds no noise cell; a fresh derivation restores it.
  if (comparison.noise === undefined) return true;
  const air = comparison.air;
  if (air?.kind === "line" && air.band !== undefined && air.text.startsWith("NO2 ")) return true;
  if (
    air?.kind === "line" &&
    air.band !== undefined &&
    (air.text.startsWith("Above a UK legal limit") ||
      air.text.startsWith("Within UK legal limits") ||
      air.text.startsWith("Well within UK legal limits"))
  ) {
    return true;
  }
  const grammar = comparison.grammar;
  if (
    grammar?.kind === "line" &&
    (grammar.text.startsWith("the nearest selective secondary school is ") ||
      grammar.text.startsWith("The nearest selective secondary school is "))
  ) {
    return true;
  }
  const nursery = comparison.nursery;
  if (
    nursery?.kind === "line" &&
    (nursery.text.startsWith("no nursery within 2 miles") ||
      nursery.text.startsWith("No nursery within 2 miles"))
  ) {
    return true;
  }
  if (card.rung === 3) {
    const primary = comparison.primary;
    if (primary?.kind === "line") {
      for (const key of [
        "secondary",
        "grammar",
        "nursery",
        "gp",
        "ae",
        "station",
        "vet",
      ] as const) {
        const cell = comparison[key];
        if (cell?.kind === "line" && cell.text === primary.text) return true;
      }
    }
  }
  return false;
}

// ------------------------------------------------------------------
// Record logic — the soft limit (D40): removing and
// re-adding is allowed and harmless; nothing hardens the
// limit (no fingerprinting, no tracking).
// ------------------------------------------------------------------

export type AddOutcome =
  | { outcome: "added"; record: ShortlistRecord }
  | { outcome: "already-saved"; record: ShortlistRecord }
  | { outcome: "full"; record: ShortlistRecord };

export function addCardToRecord(record: ShortlistRecord, card: ShortlistCard): AddOutcome {
  if (record.cards.some((saved) => saved.id === card.id))
    return { outcome: "already-saved", record };
  if (record.cards.length >= SHORTLIST_LIMIT) return { outcome: "full", record };
  return { outcome: "added", record: { v: 1, cards: [...record.cards, card] } };
}

export function removeCardFromRecord(record: ShortlistRecord, id: string): ShortlistRecord {
  return { v: 1, cards: record.cards.filter((card) => card.id !== id) };
}

export function isCardSaved(record: ShortlistRecord, id: string): boolean {
  return record.cards.some((card) => card.id === id);
}

// BUG-486 — the same-home guard on the BUG-309 refresh.
// A re-derived card replaces its stale slot only when it
// is the SAME home. The card id carries the whole identity
// (rung, postcode, home key — shortlistCardId), so an id
// mismatch is a different home: a re-resolution that lands
// elsewhere must never silently swap a saved home for
// another in its slot. On mismatch the record is returned
// unchanged — the saved home is kept, stale facts and all:
// a stale card that renders incompletely is better than a
// different home in its place. On a match the fresh facts
// replace the stale ones in place — same order, same
// savedAt; the refresh updates facts, never the save time.
// An unknown stale id is a no-op.
export function applyRefreshedCard(
  record: ShortlistRecord,
  staleId: string,
  fresh: ShortlistCard,
): ShortlistRecord {
  const stale = record.cards.find((card) => card.id === staleId);
  if (!stale) return record;
  if (fresh.id !== stale.id) return record;
  return {
    v: 1,
    cards: record.cards.map((card) =>
      card.id === staleId ? { ...fresh, savedAt: stale.savedAt } : card,
    ),
  };
}

// ------------------------------------------------------------------
// Serialisation. Parsing is tolerant in exactly one
// direction: a record from another version, or no record at
// all, reads as the empty list (a cleared list is
// indistinguishable from a never-saved one — the empty
// state is its named line, fold-in 5); a malformed card
// inside a v1 record is dropped rather than crashing the
// page, and the well-formed cards survive.
// ------------------------------------------------------------------

function isCell(value: unknown): value is ShortlistCell {
  if (typeof value !== "object" || value === null) return false;
  const cell = value as Record<string, unknown>;
  if (cell.kind === "pointer") return true;
  if (cell.kind === "line")
    return (
      typeof cell.text === "string" &&
      (cell.band === undefined ||
        cell.band === "green" ||
        cell.band === "orange" ||
        cell.band === "red")
    );
  if (cell.kind === "segments")
    return (
      Array.isArray(cell.segments) &&
      cell.segments.length > 0 &&
      cell.segments.every((segment) => {
        if (typeof segment !== "object" || segment === null) return false;
        const part = segment as Record<string, unknown>;
        return (
          typeof part.text === "string" &&
          (part.band === undefined ||
            part.band === "green" ||
            part.band === "orange" ||
            part.band === "red")
        );
      })
    );
  if (cell.kind === "distance")
    return typeof cell.name === "string" && typeof cell.miles === "number";
  return false;
}

function isCard(value: unknown): value is ShortlistCard {
  if (typeof value !== "object" || value === null) return false;
  const card = value as Record<string, unknown>;
  if (typeof card.id !== "string" || typeof card.postcode !== "string") return false;
  if (card.rung !== 1 && card.rung !== 3) return false;
  if (typeof card.scopeLabel !== "string" || typeof card.addressLine !== "string") return false;
  if (typeof card.savedAt !== "string") return false;
  if (card.homeKey !== null && typeof card.homeKey !== "string") return false;
  if (card.factsLine !== null && typeof card.factsLine !== "string") return false;
  if (card.lastSale !== null) {
    if (typeof card.lastSale !== "object") return false;
    const sale = card.lastSale as Record<string, unknown>;
    if (typeof sale.price !== "number" || typeof sale.date !== "string") return false;
    if (sale.typeLabel !== null && typeof sale.typeLabel !== "string") return false;
    if (sale.tenureLabel !== null && typeof sale.tenureLabel !== "string") return false;
  }
  if (typeof card.comparison !== "object" || card.comparison === null) return false;
  const comparison = card.comparison as Record<string, unknown>;
  // The Air quality and Noise cells are the two tolerated
  // gaps (BUG-164, BUG-403): cards saved before the row
  // existed hold no cell for it at all, and the card
  // survives — the stored record is never rewritten;
  // buildComparison serves the not-saved line for that
  // row instead.
  return COMPARISON_ROWS.every((row) =>
    row.key === "air" || row.key === "noise"
      ? comparison[row.key] === undefined || isCell(comparison[row.key])
      : isCell(comparison[row.key]),
  );
}

// The fetch validator (BUG-318/BUG-309): a card the
// server derived is trusted only when it passes the
// same shape the stored record's own parse demands.
export { isCard as isShortlistCard };

export function parseShortlistRecord(raw: string | null): ShortlistRecord {
  if (!raw) return emptyShortlistRecord();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyShortlistRecord();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyShortlistRecord();
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1 || !Array.isArray(record.cards)) return emptyShortlistRecord();
  return { v: 1, cards: record.cards.filter(isCard).slice(0, SHORTLIST_LIMIT) };
}

export function serializeShortlistRecord(record: ShortlistRecord): string {
  return JSON.stringify(record);
}

// ------------------------------------------------------------------
// Browser storage access. Every touch is guarded: storage
// can be absent (server render), refuse reads (private
// mode, disabled storage) or refuse writes (quota) — each
// refusal is the named "unavailable" state, never a silent
// failure (fold-in 5). The functions take an optional
// storage so tests drive fakes; in the browser the default
// is this origin's localStorage.
// ------------------------------------------------------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type ShortlistLoad = { status: "ok"; record: ShortlistRecord } | { status: "unavailable" };

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadShortlist(storage?: StorageLike | null): ShortlistLoad {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return { status: "unavailable" };
  try {
    return { status: "ok", record: parseShortlistRecord(store.getItem(SHORTLIST_STORAGE_KEY)) };
  } catch {
    return { status: "unavailable" };
  }
}

export function saveShortlist(record: ShortlistRecord, storage?: StorageLike | null): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  try {
    store.setItem(SHORTLIST_STORAGE_KEY, serializeShortlistRecord(record));
    return true;
  } catch {
    return false;
  }
}

// Announce a write to every island in this tab (the header
// badge, the add controls) and let the browser's own
// `storage` event carry it to other tabs.
export function notifyShortlistChanged(): void {
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SHORTLIST_UPDATED_EVENT));
  } catch {
    // A failed announcement leaves the islands showing the
    // state they last read; the next navigation re-reads.
  }
}

export function subscribeShortlistChanged(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === SHORTLIST_STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(SHORTLIST_UPDATED_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(SHORTLIST_UPDATED_EVENT, listener);
  };
}

export const SHORTLIST_FULL_NOTICE_EVENT = "cmnh:shortlist-full-notice";

// BUG-483 (13 Dec 2026, Variant A): the full notice is
// page-level, not per-button — one amber box under the buy
// bar, shown when a tap was refused while the list held 3.
// The flag is transient (a fresh page load has none); it
// clears the moment the record drops below the limit, so
// freeing a slot brings the buttons back and hides the box.
let shortlistFullNoticeRequested = false;

export function isShortlistFullNoticeRequested(): boolean {
  return shortlistFullNoticeRequested;
}

export function requestShortlistFullNotice(): void {
  shortlistFullNoticeRequested = true;
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SHORTLIST_FULL_NOTICE_EVENT));
  } catch {
    // As with the record announcement: a failed dispatch
    // leaves the islands showing the state they last read.
  }
}

export function clearShortlistFullNotice(): void {
  if (!shortlistFullNoticeRequested) return;
  shortlistFullNoticeRequested = false;
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SHORTLIST_FULL_NOTICE_EVENT));
  } catch {
    // Same as above.
  }
}

export function subscribeShortlistFullNotice(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(SHORTLIST_FULL_NOTICE_EVENT, listener);
  return () => {
    window.removeEventListener(SHORTLIST_FULL_NOTICE_EVENT, listener);
  };
}
