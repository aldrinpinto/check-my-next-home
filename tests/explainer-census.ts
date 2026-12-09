// The explainer census register (plan step M6.18, decision
// D37, on D13 — "every figure explains itself").
//
// This register is a TEST artefact only (D37 ruling 1):
// the explainers themselves stay inside each section's
// served shape — there is no central registry serving
// text. The register is the M6.18 prep's census made
// executable: 67 figure families, each judged hard or
// self-explanatory, each naming where its beside-figure
// line lives. Its ids are stable and exportable: they are
// the anchor list M7's How-we-check page and M6.19's
// contract tests use (D37 ruling 3 — the pointer is the
// section key; these ids name the figures within it).
//
// The enforcement (tests/explainer-census.test.ts) runs
// in both directions, at both depths:
//   direction one — every HARD family's named line is
//     present and non-empty on real golden bundles;
//   direction two — no note field appears on a
//     self-explanatory figure's own object;
//   fail-closed — every numeric or labelled leaf of a
//     served bundle is either a census entry's figure
//     (FIGURE_PATH_PATTERNS) or on the explicit
//     not-a-figure allowlist below, so a future figure
//     shipping unregistered fails the suite naming its
//     path.
//
// One dependency was recorded here at M6.18, not built
// (D37): the air section's D13 compliance rested on the
// How-we-check page carrying the statutory-limits
// material (prep row 46). M6.29 (D50/D57) discharges it
// jointly: the yardstick lines serve in the answer at
// report depth (row 85), and the page carries the
// limits material in full at M7.12 — the register
// entry `area.air.concentrations` records the joint
// discharge in its note.

export type CensusHardness = "hard" | "self";

export type CensusLineWhere =
  | "explainer" // the section's / answer's explainer field
  | "line-embedded" // the figure's own composed line carries it
  | "definition" // a per-label definition field (flood)
  | "basis-label" // a basis label field (nearby distances)
  | "dedicated-field" // a field serving this figure's line alone
  | "none"; // self-explanatory: no line, by D13's second direction

export interface CensusEntry {
  // The prep census row number (1–67) — the register and
  // the prep table are the same list in two forms.
  row: number;
  id: string;
  bundle: "address" | "nearby" | "soldPrices" | "crime" | "flood" | "area" | "short";
  section: string;
  figure: string;
  hardness: CensusHardness;
  depths: ("full" | "short")[];
  lineWhere: CensusLineWhere;
  // Where the line lives, as a served-shape locator.
  linePath: string | null;
  note?: string;
}

const e = (
  row: number,
  id: string,
  bundle: CensusEntry["bundle"],
  section: string,
  figure: string,
  hardness: CensusHardness,
  depths: CensusEntry["depths"],
  lineWhere: CensusLineWhere,
  linePath: string | null,
  note?: string,
): CensusEntry => ({
  row,
  id,
  bundle,
  section,
  figure,
  hardness,
  depths,
  lineWhere,
  linePath,
  note,
});

export const EXPLAINER_CENSUS: CensusEntry[] = [
  // Address (prep 2.1)
  e(
    1,
    "address.rung3-postcode-count",
    "address",
    "address",
    "rung-3 postcodeCount",
    "self",
    ["full"],
    "none",
    null,
    "Internal shape; its one user-visible number reaches a reader only through M7's search UI, which must carry its own line there.",
  ),
  // Nearby (prep 2.2)
  e(
    2,
    "nearby.distance-miles",
    "nearby",
    "nearby",
    "distance in miles per named place",
    "self",
    ["full", "short"],
    "basis-label",
    "categories[].basisLabel",
  ),
  e(
    3,
    "nearby.count-within",
    "nearby",
    "nearby",
    "countWithin per category",
    "self",
    ["full", "short"],
    "line-embedded",
    "categories[].line",
  ),
  e(
    4,
    "nearby.nearest-selective",
    "nearby",
    "nearby",
    "nearest selective secondary school",
    "hard",
    ["full"],
    "dedicated-field",
    "categories[schools-secondary].nearestSelectiveLine",
    "FIXED at M6.18: the gloss — selective means admission by entrance test — serves in the dedicated line field.",
  ),
  e(
    5,
    "nearby.detail-facts",
    "nearby",
    "nearby",
    "detail facts beside names (EV access class, recorded religion)",
    "self",
    ["full"],
    "none",
    null,
  ),
  // Sold prices (prep 2.3)
  e(
    6,
    "sold.own-sale",
    "soldPrices",
    "soldPrices",
    "own sale price + date (history list)",
    "self",
    ["full"],
    "explainer",
    "ownExplainer",
  ),
  e(
    7,
    "sold.postcode-median",
    "soldPrices",
    "soldPrices",
    "postcode median",
    "hard",
    ["full", "short"],
    "explainer",
    "median.explainer",
  ),
  e(
    8,
    "sold.building-median",
    "soldPrices",
    "soldPrices",
    "building median (flats)",
    "hard",
    ["full", "short"],
    "explainer",
    "buildingMedian.explainer",
  ),
  e(
    9,
    "sold.counted-count-span",
    "soldPrices",
    "soldPrices",
    "counted count + date span",
    "self",
    ["full"],
    "line-embedded",
    "median line",
  ),
  e(
    10,
    "sold.recent-sales",
    "soldPrices",
    "soldPrices",
    "recent sales list (price + date + address)",
    "self",
    ["full"],
    "none",
    null,
  ),
  e(
    11,
    "sold.recorded-count",
    "soldPrices",
    "soldPrices",
    "recordedCount (all recorded sales, both categories)",
    "self",
    ["full"],
    "none",
    null,
    "WATCH from the prep: two counts with different bases sit in one shape; the median's own line names its base, so the reader is protected.",
  ),
  // Crime (prep 2.4)
  e(
    12,
    "crime.total",
    "crime",
    "crime",
    "12-month total",
    "hard",
    ["full", "short"],
    "explainer",
    "crime.explainer",
  ),
  e(
    13,
    "crime.category-counts",
    "crime",
    "crime",
    "category counts (14 publisher slugs)",
    "hard",
    ["full"],
    "explainer",
    "crime.explainer",
    "What is inside buckets like 'other crime' is derivation material for How-we-check (M7), not a beside-figure line.",
  ),
  e(
    14,
    "crime.monthly-counts",
    "crime",
    "crime",
    "12 monthly counts",
    "self",
    ["full"],
    "none",
    null,
  ),
  e(
    15,
    "crime.stale-line",
    "crime",
    "crime",
    "stale line",
    "self",
    ["full", "short"],
    "line-embedded",
    "crime.staleLine",
    "A line, not a figure (the prep's census marks its hardness '—'): its travel at both depths is asserted in the state matrix and the short-bundle suite.",
  ),
  // Flood, report depth (prep 2.5)
  e(
    16,
    "flood.label",
    "flood",
    "flood",
    "zone / band label (FZ3, High, Very low…)",
    "hard",
    ["full"],
    "definition",
    "flood.layers[].covering.definition",
  ),
  e(
    17,
    "flood.proximity-miles",
    "flood",
    "flood",
    "proximity / beyond miles per label",
    "self",
    ["full"],
    "definition",
    "flood.layers[].proximity[].definition",
  ),
  e(
    18,
    "flood.limits",
    "flood",
    "flood",
    "the bundle's limits (point-not-property; no past-flooding record; insurers' own models)",
    "hard",
    ["full"],
    "dedicated-field",
    "flood.howWeCheck",
  ),
  // Area — constraints, heritage, nature (prep 2.6)
  e(
    19,
    "area.constraints.inside-facts",
    "area",
    "constraints",
    "constraints inside facts + absence lines",
    "self",
    ["full", "short"],
    "explainer",
    "sections.constraints.explainer",
  ),
  e(
    20,
    "area.constraints.article4-rights",
    "area",
    "constraints",
    "Article 4 removed-rights codes",
    "hard",
    ["full"],
    "line-embedded",
    "sections.constraints.article4 rights translations",
  ),
  e(
    21,
    "area.polygon-miles",
    "area",
    "constraints",
    "polygon nearest / beyond miles",
    "self",
    ["full", "short"],
    "line-embedded",
    "beyond lines embed the distance basis",
  ),
  e(
    22,
    "area.heritage.listed-count",
    "area",
    "heritage",
    "heritage listed count + nearest 3",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.heritage.listed.line",
  ),
  e(
    23,
    "area.heritage.grade",
    "area",
    "heritage",
    "listed building grade (I, II*, II)",
    "hard",
    ["full", "short"],
    "explainer",
    "sections.heritage.explainer",
    "FIXED at M6.18: the grade gloss, in the publisher's terms, joins the heritage explainer.",
  ),
  e(
    24,
    "area.heritage.nhle-number",
    "area",
    "heritage",
    "NHLE entry number",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.heritage.atPoint.line",
  ),
  e(
    25,
    "area.nature.designation-labels",
    "area",
    "nature",
    "nature designation labels (SSSI, SAC, SPA, Ramsar)",
    "hard",
    ["full", "short"],
    "explainer",
    "sections.nature.explainer",
    "FIXED at M6.18: the four designations are expanded in the nature explainer — the expansion is filed once in the served data (D37); the website expands at first mention, the report carries the expansion in the line itself.",
  ),
  e(
    26,
    "area.nature.place-miles-count",
    "area",
    "nature",
    "nature place miles + placesWithinCount",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.nature.placesLine",
  ),
  e(
    27,
    "area.nature.ancient-woodland",
    "area",
    "nature",
    "ancient woodland inside / absence + the provisional-inventory caveat",
    "hard",
    ["full", "short"],
    "dedicated-field",
    "sections.nature.ancientWoodlandInventoryLine",
    "FIXED at M6.18: ANCIENT_WOODLAND_INVENTORY_LINE, written but previously served nowhere, is wired into the section's served shape.",
  ),
  e(
    28,
    "area.nature.priority-habitat",
    "area",
    "nature",
    "priority habitat nearest + types",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.nature.priorityHabitat.line",
  ),
  // Area — EPC (prep 2.7)
  e(
    29,
    "area.epc.band",
    "area",
    "epc",
    "band + potential band per certificate",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.epc.certificates[].assessmentLabel",
  ),
  e(
    30,
    "area.epc.rating",
    "area",
    "epc",
    "rating number",
    "hard",
    ["full"],
    "dedicated-field",
    "sections.epc.certificates[].ratingLine",
    "FIXED at M6.18: each certificate's rating gains its scale line — the register's score, from which the band derives.",
  ),
  e(31, "area.epc.floor-area", "area", "epc", "floor area (sq m)", "self", ["full"], "none", null),
  e(
    32,
    "area.epc.energy-costs",
    "area",
    "epc",
    "modelled energy costs (per certificate)",
    "hard",
    ["full"],
    "line-embedded",
    "sections.epc.certificates[].energyCosts.line",
  ),
  e(
    33,
    "area.epc.spread",
    "area",
    "epc",
    "spread percentages + counts per band, per assessment kind",
    "hard",
    ["full"],
    "line-embedded",
    "sections.epc.spread.rows[].line",
  ),
  e(
    34,
    "area.epc.certificate-count",
    "area",
    "epc",
    "certificateCountAtPostcode",
    "self",
    ["full"],
    "none",
    null,
  ),
  // Area — council tax (prep 2.8)
  e(
    35,
    "area.council-tax.band-d-average",
    "area",
    "councilTax",
    "Band D area average",
    "hard",
    ["full", "short"],
    "line-embedded",
    "sections.councilTax.line",
  ),
  e(
    36,
    "area.council-tax.components",
    "area",
    "councilTax",
    "component split + parish figure",
    "self",
    ["full"],
    "line-embedded",
    "sections.councilTax.parish.line",
  ),
  e(
    37,
    "area.council-tax.bands-table",
    "area",
    "councilTax",
    "per-band table (bands A–H/I, annual + monthly)",
    "hard",
    ["full"],
    "dedicated-field",
    "sections.councilTax.bandsLine",
    "FIXED at M6.18 (the prep's PARTIAL row): the served shape now states the derivation — the other bands are set from Band D by fixed statutory ratios, in ninths of Band D. The full derivation also belongs to How-we-check (M7).",
  ),
  e(
    38,
    "area.council-tax.monthly",
    "area",
    "councilTax",
    "monthly-equivalent line",
    "hard",
    ["full", "short"],
    "line-embedded",
    "sections.councilTax.monthlyLine",
  ),
  // Area — Census, IMD, air, noise, benefits, solar (prep 2.9)
  e(
    39,
    "area.census.table-counts",
    "area",
    "census",
    "Census table counts (6 tables)",
    "self",
    ["full"],
    "explainer",
    "sections.census.explainer",
  ),
  e(
    40,
    "area.census.table-percentages",
    "area",
    "census",
    "Census table percentages",
    "hard",
    ["full"],
    "explainer",
    "sections.census.explainer",
    "FIXED at M6.18: the own-total line joins the Census explainer — each table's percentages are of that table's own total, and the totals differ because of Census disclosure control.",
  ),
  e(
    41,
    "area.census.median-age",
    "area",
    "census",
    "median age",
    "hard",
    ["full"],
    "line-embedded",
    "sections.census.medianAge.line",
  ),
  e(
    42,
    "area.census.social-rented",
    "area",
    "census",
    "social-rented share",
    "hard",
    ["full"],
    "line-embedded",
    "sections.census.socialRented.line",
  ),
  e(
    43,
    "area.census.totals",
    "area",
    "census",
    "residentsTotal / householdsTotal",
    "self",
    ["full"],
    "none",
    null,
    "WATCH from the prep: bare totals whose source tables are not named in the served shape; renderers should take totals from the tables, which carry them.",
  ),
  e(
    44,
    "area.imd.decile",
    "area",
    "imd",
    "IMD decile + filed summary",
    "hard",
    ["full"],
    "explainer",
    "sections.imd.explainer",
  ),
  e(
    45,
    "area.imd.domain-deciles",
    "area",
    "imd",
    "IMD domain deciles (x7)",
    "hard",
    ["full"],
    "explainer",
    "sections.imd.explainer",
  ),
  e(
    46,
    "area.air.concentrations",
    "area",
    "air",
    "air NO2 / PM2.5 / PM10 (µg/m³)",
    "hard",
    ["full", "short"],
    "explainer",
    "sections.air.explainer",
    "Re-pointed at M6.29 (D50/D57): beside-figure compliance here covers the modelled basis only. What the values mean against the statutory limits is now discharged jointly — in the answer at report depth by the yardstick lines (row 85, area.air.yardsticks), and in full on the air How-we-check page carrying the limits material at M7.12, with their instruments (D52/R8). The dependency recorded at M6.18 (D37) is discharged on those two legs together; the modelled-basis explainer itself is unchanged.",
  ),
  e(
    47,
    "area.noise.bands",
    "area",
    "noise",
    "noise bands (day / night, per source)",
    "self",
    ["full", "short"],
    "explainer",
    "sections.noise.explainer",
  ),
  e(
    48,
    "area.benefits.series-counts",
    "area",
    "benefits",
    "benefits series counts (x3)",
    "hard",
    ["full"],
    "explainer",
    "sections.benefits.explainer",
  ),
  e(
    49,
    "area.benefits.claimant-pct",
    "area",
    "benefits",
    "Claimant Count percentage",
    "hard",
    ["full"],
    "dedicated-field",
    "sections.benefits.series[claimant_count].pctLine",
    "FIXED at M6.18: the base — of the working-age population — serves in the series' own pctLine, not only in a code comment.",
  ),
  e(
    50,
    "area.benefits.bases",
    "area",
    "benefits",
    "benefits bases (residents / households counts)",
    "hard",
    ["full"],
    "dedicated-field",
    "sections.benefits.basesLine",
    "FIXED at M6.18: the bases are labelled in the served shape — the small area's Census residents and households, filed as the series' context.",
  ),
  e(
    51,
    "area.solar.yield",
    "area",
    "solar",
    "solar yield (kWh per kWp per year)",
    "hard",
    ["full"],
    "line-embedded",
    "sections.solar.line + basisLine",
  ),
  e(
    52,
    "area.solar.irradiation",
    "area",
    "solar",
    "solar irradiation (kWh/m²)",
    "hard",
    ["full"],
    "line-embedded",
    "sections.solar.line",
  ),
  // Area — planning hand-off and company ownership (prep 2.10)
  e(
    53,
    "area.planning.handoff",
    "area",
    "planningApplications",
    "planning hand-off (no figures serve)",
    "self",
    ["full"],
    "explainer",
    "sections.planningApplications.explainer",
    "Recorded so a future filing step that adds figures fails closed until it adds rows here.",
  ),
  e(
    54,
    "area.company.facts",
    "area",
    "companyOwnership",
    "company: proprietor name, title number, tenure, dates, status",
    "self",
    ["full"],
    "explainer",
    "sections.companyOwnership.explainer",
  ),
  e(
    55,
    "area.company.sic-codes",
    "area",
    "companyOwnership",
    "company: SIC codes on the snapshot",
    "hard",
    ["full"],
    "dedicated-field",
    "sections.companyOwnership titles[].snapshot.sicCodesLine",
    "FIXED at M6.18 (the prep's latent row): the snapshot gains the SIC explainer inside the section's served shape. The section stays behind its flag — the flag's position does not change at this step.",
  ),
  // Headline depth — the short bundle's deltas (prep 2.11)
  e(
    56,
    "short.sold-median",
    "short",
    "soldPrices",
    "short sold-prices median / own last sale",
    "hard",
    ["short"],
    "explainer",
    "sections.soldPrices.explainer",
  ),
  e(
    57,
    "short.crime-total-asb",
    "short",
    "crime",
    "short crime total + ASB count",
    "hard",
    ["short"],
    "explainer",
    "sections.crime.explainer",
  ),
  e(
    58,
    "short.flood-labels",
    "short",
    "flood",
    "short flood zone / band labels",
    "hard",
    ["short"],
    "definition",
    "sections.flood.layers[].coveringDefinition",
    "FIXED at M6.18 (D37 ruling 2, a narrow amendment to D28): the COVERING label's EA definition is picked into the short bundle; proximity definitions stay at report depth.",
  ),
  e(
    59,
    "short.epc-headline-band",
    "short",
    "epc",
    "short EPC headline band",
    "self",
    ["short"],
    "line-embedded",
    "sections.epc.headlineAssessmentLabel",
    "FIXED at M6.18 (D37 ruling 2, restoring D7): the headline band carries the newest certificate's predicted/assessed label — the slimming had dropped it by omission.",
  ),
  e(
    60,
    "short.council-tax-line",
    "short",
    "councilTax",
    "short council-tax line",
    "hard",
    ["short"],
    "line-embedded",
    "sections.councilTax.line",
  ),
  e(
    61,
    "short.air-noise",
    "short",
    "air",
    "short air NO2 / short noise road day band",
    "hard",
    ["short"],
    "line-embedded",
    "sections.air.line / sections.noise.line",
  ),
  e(
    62,
    "short.whole-sections",
    "short",
    "constraints",
    "short constraints / heritage / nature / nearby",
    "self",
    ["short"],
    "explainer",
    "the sections travel whole or near-whole through the projection",
    "Inherits rows 19–28's verdicts at headline depth — including the grade and designation fixes, which are therefore explained at both depths.",
  ),
  // Prospective rows for the sections built at M6.16/M6.17
  // (prep 2.12) — RE-VERIFIED against the built shapes at
  // M6.18: no row is contradicted. Building safety's
  // explainer carries the two order types with their Act
  // sections, and each decision's kindLine glosses its own
  // kind; broadband's explainer states availability, never
  // a speed a home will get and never take-up, and the
  // unclassified share serves as its own named line;
  // mobile's every served line names the council and the
  // section explainer states the modelled basis.
  e(
    63,
    "area.building-safety.decision-counts",
    "area",
    "buildingSafety",
    "building safety: decision counts / dates per building",
    "self",
    ["full"],
    "line-embedded",
    "sections.buildingSafety.tribunal.line",
  ),
  e(
    64,
    "area.building-safety.order-types",
    "area",
    "buildingSafety",
    "building safety: order-type labels (remediation order, remediation contribution order, Section 123 / 124)",
    "hard",
    ["full"],
    "explainer",
    "sections.buildingSafety.explainer",
  ),
  e(
    65,
    "area.broadband.gigabit-pct",
    "area",
    "broadband",
    "broadband: gigabit-capable percentage",
    "hard",
    ["full", "short"],
    "explainer",
    "sections.broadband.explainer",
  ),
  e(
    66,
    "area.broadband.bands-unclassified",
    "area",
    "broadband",
    "broadband: speed-band shares + unclassified share",
    "hard",
    ["full"],
    "line-embedded",
    "sections.broadband.unclassifiedLine + bandsLine",
  ),
  e(
    67,
    "area.mobile.operator-pct",
    "area",
    "mobile",
    "mobile: at-least-one-operator percentage, per service",
    "hard",
    ["full"],
    "line-embedded",
    "sections.mobile.services[].line",
  ),
  // Rows 68–71 — the crime calibration (M6.20, decision
  // D39). The per-head figure carries its basis inside the
  // figure object itself (residents + the basis line), and
  // the England comparison carries England's figure inside
  // its own line — the multiple never travels without both
  // figures beside it, which is D39's form rule, so both
  // rows are hard at both depths.
  e(
    68,
    "crime.per-head",
    "crime",
    "crime",
    "crime: per-head figure (recorded crimes per 1,000 residents, Basis B)",
    "hard",
    ["full", "short"],
    "dedicated-field",
    "crime.perHead.basisLine",
  ),
  e(
    69,
    "crime.england-comparison",
    "crime",
    "crime",
    "crime: England per-head figure and the multiple against it",
    "hard",
    ["full", "short"],
    "line-embedded",
    "crime.englandFigure.line",
  ),
  e(
    70,
    "short.crime-per-head",
    "short",
    "crime",
    "short crime: per-head line",
    "hard",
    ["short"],
    "line-embedded",
    "sections.crime.perHeadLine",
  ),
  e(
    71,
    "short.crime-england-comparison",
    "short",
    "crime",
    "short crime: England comparison line",
    "hard",
    ["short"],
    "line-embedded",
    "sections.crime.englandLine",
  ),
  // Rows 72–75 — the missing layers (M6.21, decision
  // D41). Brownfield's per-site figures ride each site's
  // own composed line, the listed buildings form (row
  // 22's precedent); the never-a-plot-claim wording rides
  // the constraints explainer and the block's count line.
  // The built-up area's only figures are its polygon
  // miles, riding row 21's patterns; its name is the
  // filed polygon's own. The four heritage layers are
  // the monument shape with their own lines — the buffer
  // zone's inside line is a distinct sentence from the
  // site's, because the facts are distinct. The EPC
  // improvements are HARD: a modelled saving is exactly
  // the figure a reader can mistake for a promise, so
  // every step carries its figures inside its own line,
  // under the block line that names them the
  // certificate's own suggestions, not advice (D41).
  e(
    72,
    "area.constraints.brownfield-sites",
    "area",
    "constraints",
    "brownfield: count within 2 miles + per-site miles, hectares, min/max net dwellings",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.constraints.brownfield.within[].line",
  ),
  e(
    73,
    "area.constraints.built-up-area",
    "area",
    "constraints",
    "built-up area: the covering area's name + inside/nearest facts",
    "self",
    ["full", "short"],
    "line-embedded",
    "sections.constraints.builtUpArea.line",
    "The name is the filed polygon's own (ONS December 2024); the miles ride row 21's polygon patterns.",
  ),
  e(
    74,
    "area.heritage.new-layers",
    "area",
    "heritage",
    "heritage: world heritage site / battlefield / protected wreck / buffer zone inside + nearest miles",
    "self",
    ["full"],
    "line-embedded",
    "sections.heritage worldHeritageSites / battlefields / protectedWrecks / worldHeritageBufferZones lines",
    "The monument shape (row 21's family) with each layer's own line; absent from the short skim, as monuments are.",
  ),
  e(
    75,
    "area.epc.improvements",
    "area",
    "epc",
    "EPC suggested improvements: per-step typical saving + indicative cost + cumulative ratings after",
    "hard",
    ["full"],
    "line-embedded",
    "sections.epc.certificates[].improvements.steps[].line",
    "D41: the register's modelled steps in register sequence — never advice, and the savings are never summed; the block's closing line carries only the final step's cumulative ratings.",
  ),
  // M6.22 (decision D42) — live flood warnings + school
  // deadlines, rows 76–78.
  e(
    76,
    "flood.live-warnings",
    "flood",
    "flood",
    "live warning severity level (the EA's 1–3) + the count beyond the block's cap",
    "hard",
    ["full"],
    "line-embedded",
    "flood.liveWarnings.warnings[].line",
    "D42: the severity is the EA's own scale, served as its verbatim label joined to the EA's area name in the warning's own line; the block carries the EA attribution and the official-service link, and the checked-at stamp times the fact. The EA's message text is publisher text, quoted under that attribution — not a figure of ours.",
  ),
  e(
    77,
    "short.flood-live-warnings",
    "short",
    "flood",
    "live warning severity level at headline depth",
    "hard",
    ["short"],
    "line-embedded",
    "sections.flood.liveWarnings.warnings[].line",
    "D42: the headline carries severity, area, raised time and the official link — never the EA's message (report depth, row 76). The named no-warning line does not travel to this depth; the failure line does.",
  ),
  e(
    78,
    "nearby.school-deadlines",
    "nearby",
    "nearby",
    "school application closing dates (31 October secondary / 15 January primary)",
    "hard",
    ["full"],
    "line-embedded",
    "schoolDeadlines.line",
    "D42: the statutory national closing dates in the School Admissions Code for England — the line itself names the Code and carries the supplementary-form caveat beside the dates. Wales serves its named council line under the same entry; Scotland and Northern Ireland serve nothing. Kept current by the plan's annual ops check.",
  ),
  // M6.25 (founder ruling at M6.23) — the CQC rating word on
  // the nearby health rows, row 79.
  e(
    79,
    "nearby.cqc-rating",
    "nearby",
    "nearby",
    "the location's overall CQC rating word on GP, A&E and maternity places",
    "self",
    ["full"],
    "none",
    null,
    "The regulator's own published label, filed at M4.7 and served verbatim — a filed fact, not a score of ours (D9 bars our scores, never a regulator's published word). Self-explanatory by D13: the word is the explanation. The date beside it is the rating's Publication Date as CQC's file carries it, filed as what it is; the date leaf is covered by the date allowance in NOT_A_FIGURE below. Full depth only — the short bundle's derivation never reads the field.",
  ),
  // M6.26 (decision D48) — the U-value inside a
  // certificate's construction descriptions, row 80.
  e(
    80,
    "area.epc.construction",
    "area",
    "epc",
    "the U-value carried as text inside a certificate's recorded construction descriptions",
    "hard",
    ["full"],
    "line-embedded",
    "sections.epc.certificates[].construction.uValueLine",
    "D48: each certificate's recorded construction descriptions serve verbatim, per certificate, at report depth — disagreements between a home's certificates stand whole. A U-value exists only as text inside a new-build SAP description ('Average thermal transmittance 0.27 W/m²K'), never extracted, computed or converted: there is no numeric U-value field in the served shape. The block's basis line (construction.line) states what the descriptions are and what an '(assumed)' marker means; this row's line serves wherever a transmittance description appears. The groups' per-element 0–5 efficiency ratings are dropped at filing and never serve. Full depth only — the short bundle's derivation never reads the block.",
  ),
  // M6.27 (decisions D49 and D54) — the recorded flood
  // defences block, rows 81–82.
  e(
    81,
    "flood.defences",
    "flood",
    "flood",
    "the recorded defences within two miles: the true count, each defence's maintainer category and condition grade",
    "hard",
    ["full"],
    "dedicated-field",
    "flood.defences.caveat",
    "D49/D54: the EA's AIMS register served as a list — nearest first, capped, with the overflow line carrying the true total. The block's structural caveat is the family's line: defences reduce the chance of flooding, they do not remove it, and the register is the EA's record of the defences it owns, manages or inspects. The maintainer serves as its filed category verbatim (the loader's fail-closed vocabulary contract is what makes a category safe to print; 'Unknown' serves as its named absence) and the condition in the EA's grade words mapped from the filed code — publisher categories and grades, never a judgement of ours, and no line claims a defence protects this home. The RoFRS bridge line and each defence's own named-absence lines ride in the same family. Report depth only — the short bundle's derivation never reads the block.",
  ),
  e(
    82,
    "flood.defences-sop",
    "flood",
    "flood",
    "a defence's design and current standards of protection (the 1-in-n figures)",
    "hard",
    ["full"],
    "line-embedded",
    "flood.defences.defences[].designSopExplainer",
    "D49: a bare '1 in 100' is meaningless, so each standard-of-protection figure travels with its pinned D13 line beside it — the design standard explained on every defence that files one, the current standard by its twin line (defences[].currentSopExplainer). The Agency's quality flag on the design standard (designSopQuality) is publisher text served only where a design standard itself is filed. No figure is converted, combined or compared, and an unfiled standard serves its named absence, never a borrowed one.",
  ),
  // M6.28 (decisions D49 and D55) — the climate outlook
  // block, rows 83–84.
  e(
    83,
    "flood.climate",
    "flood",
    "flood",
    "the climate outlook block's fence: one published scenario, not a forecast",
    "hard",
    ["full"],
    "dedicated-field",
    "flood.climate.basisLine",
    "D49/D55: the block serves the EA's Climate Change 1 scenario likelihoods at the postcode point — a published scenario, never a forecast and never a prediction about any home. The basis line is the family's line: it states what the block is before any band serves, and the caveat line beside it carries the EA's own cautions (likelihood is hard to predict, especially further into the future; the modelled likelihood could turn out bigger or smaller; the models cannot say when within the period). The scenario bands themselves serve with the publisher's definitions — the same pinned band table the present-day layers use, the thresholds being identical under the scenario — and no figure in the block is ever set against a present-day figure: no comparison, no delta, no trend. Report depth only — the short bundle's derivation never reads the block.",
  ),
  e(
    84,
    "flood.climate-scenario",
    "flood",
    "flood",
    "each climate source's scenario basis: the UKCP18 / RCP 8.5 allowances and their epoch bounds",
    "hard",
    ["full"],
    "line-embedded",
    "flood.climate.sources[].scenarioLine",
    "D55: a scenario band without its basis named is a bare figure, so each source's scenario line travels with its answer in every state — rivers UKCP18 / RCP 8.5 / Central covering 2040–2069, the sea Higher Central covering 2036–2065 with cumulative sea level rise to 2065, surface water Central covering 2040–2060. The epoch years inside the line are the explanation the figure travels with: each half carries its own bounds, and the EA service's blended span (between 2036 and 2069) never serves. No 2080s horizon serves anywhere in the block.",
  ),
  // M6.29 (decisions D50 and D57) — the air yardstick
  // lines, row 85.
  e(
    85,
    "area.air.yardsticks",
    "area",
    "air",
    "the air figures against the UK legal limit and the WHO 2021 guideline, per pollutant",
    "hard",
    ["full"],
    "line-embedded",
    "sections.air.yardsticks.pollutants[].yardstickLine",
    "D50/D57: at report depth each air figure's position against the two yardsticks serves beside it — the yardstick line names both yardsticks with owner and statistic (the UK legal limit under the Air Quality Standards Regulations 2010 as amended; the World Health Organization's 2021 guideline — always a guideline, never a limit), the summary line carries the position in the pinned forms, and the block's basis line carries the not-a-compliance-finding basis: whether a legal limit is met is decided for whole zones, never from one square's modelled figure and never for an individual home. The PM2.5 statutory target (10 by 2040) is never substituted for the limit. Report depth only — the short bundle's derivation never reads the field.",
  ),
  // M6.30 (decision D59) — the Air Quality Management
  // Areas block, row 86.
  e(
    86,
    "area.air.aqma",
    "area",
    "air",
    "AQMA status (inside area name and authority / nearest boundary distance / filed-set count in the none line)",
    "hard",
    ["full"],
    "line-embedded",
    "sections.air.aqma",
    "D59: the declared-area fact for the postcode point serves with its D13 basis line — what an AQMA is, that the council must publish an action plan, and that the designation is not a measurement of the air at the home. The boundaries file carries no per-area dates, so the block carries the dataset edition date (the register pages that hold per-area dates are never read); the nearest figure is a boundary distance on the D22 basis, named as such in its line; the none line's completeness claim is exactly what the loader's coverage contract (total band + per-nation floors over one UK-wide file) enforces. Report depth only — the headline projection never picks the block.",
  ),
  // M6.31 (decisions D50, D61 and D63) — the charging
  // zones section, row 87.
  e(
    87,
    "area.charging-zones",
    "area",
    "chargingZones",
    "charging-zone status (inside scheme, class and charging start date / the complete set's date in the outside line / the filed-set count)",
    "hard",
    ["full"],
    "line-embedded",
    "sections.chargingZones",
    "D50/D61/D63: the charging-zone fact for the postcode point serves with its D13 basis line — what a charging zone is, that whether a vehicle is charged depends on the vehicle and not on the home, and that the date shown for a zone is the date its charges, or its penalties, began. Inside serves on the covering scheme's own evidence regardless of the completeness gate; the full outside line serves only behind the gate (all thirteen register schemes filed and the set's oldest filing no more than 120 days old, computed at answer time from the filed set and its stamps), and while the set is incomplete the outside answer is the named-gap line naming the missing scheme — Portsmouth's Clean Air Zone, whose boundary the council does not publish. Charging amounts are never filed; the Oxford Zero Emission Zone's own bands (£0/£2/£4/£10 by vehicle type, 7am–7pm) are the one served exception, and no distance to a zone is ever served. Report depth only — the headline projection never picks the section.",
  ),
  // M6.32 (decisions D50, D60 and D62) — the industrial
  // sites block's releases, row 88. DRAFT STATE (D58
  // overlap build): the row number assumes M6.31's row 87
  // lands first, as the queue order has it; integration
  // re-verifies against the true tree.
  e(
    88,
    "nearby.industrial-sites.releases",
    "nearby",
    "what's nearby",
    "releases to air (the operator-reported quantity and the reporting threshold, per substance, per site)",
    "hard",
    ["full"],
    "line-embedded",
    "industrialSites.thresholdLine",
    "D50/D60/D62: every quantity in the block is the operator's own report to the Environment Agency for the named year, and the block says so on its reported line; the threshold line beside the figures states what a reporting threshold is and that below it is not a measurement of zero — a below-threshold return files no quantity at all (quantity NULL + the flag), structurally distinct from a quantified return of 0. Figures are never totalled and never ranked across substances or sites: substances are incommensurable. The block serves behind INDUSTRIAL_SITES_ENABLED (D60) at the end of What's Nearby, England only — Wales, Scotland and Northern Ireland serve the named not-covered state naming their own inventories. Report depth only — the short bundle's derivation never reads the block.",
  ),
  // M6.34 (decisions D51 and D65) — the leavers'
  // destinations families, rows 89–94. DRAFT STATE (D58
  // overlap build): the row numbers assume M6.32's row 88
  // lands first, as the queue order has it (M6.33 added no
  // family); integration re-verifies against the true
  // tree. One hard family per served share, per the step
  // text, with the cohort family counted separately: the
  // cohort count is itself a published figure whose line
  // must name the cohort and the publication lag. Every
  // family's line lives on the stage object itself — the
  // cohort line for the count, the sustained line for the
  // five shares — so the block's figures never travel
  // without them.
  e(
    89,
    "nearby.destinations.cohort",
    "nearby",
    "schools",
    "the destinations cohort (the leavers counted, per school, per stage)",
    "hard",
    ["full"],
    "line-embedded",
    "categories[].places[].destinations.ks4.cohortLine / .ks5.cohortLine",
    "D51/D65: the cohort count is DfE's published count of the school's leavers for the named cohort year, and its line names the cohort (the students who finished key stage 4, or 16 to 19 study, in the leaver year), states that this is the most recent cohort DfE has published, and names the publication month — the roughly two-year publication lag stays visible beside the figure, never buried. Report depth only — the short bundle's derivation never reads the block.",
  ),
  e(
    90,
    "nearby.destinations.overall",
    "nearby",
    "schools",
    "the overall sustained destination share (per school, per stage)",
    "hard",
    ["full"],
    "line-embedded",
    "categories[].places[].destinations.ks4.sustainedLine / .ks5.sustainedLine",
    "D51/D65: the release's headline measure — the share of the cohort in a sustained education, employment or apprenticeship destination — served verbatim as published, under the stage's sustained line (stayed in the destination for at least six months of the following school year). A share the release marks 'low' (a positive share under 0.5%) serves as a flagged value, never a zero. No national figure stands beside a school's (declined under D51, held in D65), and the not-sustained and not-captured remainders never serve. Report depth only.",
  ),
  e(
    91,
    "nearby.destinations.education",
    "nearby",
    "schools",
    "the sustained education share (per school, per stage)",
    "hard",
    ["full"],
    "line-embedded",
    "categories[].places[].destinations.ks4.sustainedLine / .ks5.sustainedLine",
    "D51/D65: the share of the cohort in a sustained education destination, served verbatim as published under the stage's sustained line and cohort line. The KS4 file's education split (school sixth form / sixth form college / further education) is not filed and never serves — D65's field set is the four headline shares plus higher education at KS5. Report depth only.",
  ),
  e(
    92,
    "nearby.destinations.he",
    "nearby",
    "schools",
    "the higher education share (16 to 19 stage only)",
    "hard",
    ["full"],
    "line-embedded",
    "categories[].places[].destinations.ks5.sustainedLine",
    "D51/D65: of the 16 to 19 cohort, the share in a sustained higher education destination — a plain published destination category of the release, served verbatim under the stage's sustained line. It is NOT a Russell Group figure: the 16-19 release file carries no Russell Group column at all, so the exclusion cannot leak from this source, and no such figure serves from any other. KS5 stage only; the KS4 stage carries the field as null. Report depth only.",
  ),
  e(
    93,
    "nearby.destinations.apprenticeships",
    "nearby",
    "schools",
    "the sustained apprenticeships share (per school, per stage)",
    "hard",
    ["full"],
    "line-embedded",
    "categories[].places[].destinations.ks4.sustainedLine / .ks5.sustainedLine",
    "D51/D65: the share of the cohort in a sustained apprenticeship, served verbatim as published under the stage's sustained line and cohort line. Report depth only.",
  ),
  e(
    94,
    "nearby.destinations.employment",
    "nearby",
    "schools",
    "the sustained employment share (per school, per stage)",
    "hard",
    ["full"],
    "line-embedded",
    "categories[].places[].destinations.ks4.sustainedLine / .ks5.sustainedLine",
    "D51/D65: the share of the cohort in sustained employment, served verbatim as published under the stage's sustained line and cohort line. Report depth only.",
  ),
];

// ------------------------------------------------------------------
// The fail-closed leaf walk
// ------------------------------------------------------------------
//
// A leaf is any primitive (string, number, boolean) in a
// served bundle. Its path is normalised by replacing every
// array index with []. A leaf is REGISTERED when its
// normalised path matches a FIGURE_PATH_PATTERNS entry
// (each pattern names the census ids whose figure lives at
// those paths) or a NOT_A_FIGURE pattern (dates,
// identifiers, names, postcodes, coordinates, structural
// state labels and the like — values that are not figures
// at all). Anything else is returned by
// findUnregisteredLeaves, naming its concrete path.

export interface FigurePathPattern {
  pattern: RegExp;
  censusIds: string[];
}

const p = (pattern: string, ...censusIds: string[]): FigurePathPattern => ({
  pattern: new RegExp(`^${pattern}$`),
  censusIds,
});

// Patterns are matched against normalised paths rooted at
// the bundle kind: "address." / "nearby." / "soldPrices." /
// "crime." / "flood." / "area." / "short.".
export const FIGURE_PATH_PATTERNS: FigurePathPattern[] = [
  // Nearby figures
  p("nearby\\.categories\\[\\]\\.places\\[\\]\\.miles", "nearby.distance-miles"),
  p("nearby\\.categories\\[\\]\\.countWithin", "nearby.count-within"),
  p("nearby\\.categories\\[\\]\\.beyondNearest\\.miles", "nearby.distance-miles"),
  p("nearby\\.categories\\[\\]\\.nearestSelective\\.miles", "nearby.nearest-selective"),
  p("nearby\\.categories\\[\\]\\.selectiveSchools\\[\\]\\.miles", "nearby.nearest-selective"),
  p("nearby\\.categories\\[\\]\\.nearestSelectiveLine", "nearby.nearest-selective"),
  p("nearby\\.categories\\[\\]\\.places\\[\\]\\.cqcRating\\.rating", "nearby.cqc-rating"),
  // Industrial sites (M6.32): the site's distance on the
  // D22 basis is the distance family's own figure; the
  // release quantities and thresholds are the new family's.
  p("nearby\\.industrialSites\\.sites\\[\\]\\.miles", "nearby.distance-miles"),
  p(
    "nearby\\.industrialSites\\.sites\\[\\]\\.releases\\[\\]\\.(quantityKg|thresholdKg)",
    "nearby.industrial-sites.releases",
  ),
  // School destinations (M6.34): the cohort count and
  // the five served shares on the secondary places'
  // destinations stages.
  p(
    "nearby\\.categories\\[\\]\\.places\\[\\]\\.destinations\\.(ks4|ks5)\\.cohortCount",
    "nearby.destinations.cohort",
  ),
  p(
    "nearby\\.categories\\[\\]\\.places\\[\\]\\.destinations\\.(ks4|ks5)\\.overall\\.value",
    "nearby.destinations.overall",
  ),
  p(
    "nearby\\.categories\\[\\]\\.places\\[\\]\\.destinations\\.(ks4|ks5)\\.education\\.value",
    "nearby.destinations.education",
  ),
  p(
    "nearby\\.categories\\[\\]\\.places\\[\\]\\.destinations\\.(ks4|ks5)\\.higherEducation\\.value",
    "nearby.destinations.he",
  ),
  p(
    "nearby\\.categories\\[\\]\\.places\\[\\]\\.destinations\\.(ks4|ks5)\\.apprenticeships\\.value",
    "nearby.destinations.apprenticeships",
  ),
  p(
    "nearby\\.categories\\[\\]\\.places\\[\\]\\.destinations\\.(ks4|ks5)\\.employment\\.value",
    "nearby.destinations.employment",
  ),
  // Sold prices figures
  p("soldPrices\\.ownHistory\\[\\]\\.price", "sold.own-sale"),
  p("soldPrices\\.median\\.value", "sold.postcode-median"),
  p("soldPrices\\.median\\.counted", "sold.counted-count-span"),
  p("soldPrices\\.building\\.median\\.value", "sold.building-median"),
  p("soldPrices\\.building\\.median\\.counted", "sold.counted-count-span"),
  p("soldPrices\\.building\\.sales\\[\\]\\.price", "sold.building-median"),
  p("soldPrices\\.recentSales\\[\\]\\.price", "sold.recent-sales"),
  // The counted set (M8.2): every category-A sale behind
  // the postcode median, widened onto the bundle for the
  // report's dot plot. A counted sale's price is the
  // recorded-sale price figure — the recent-sales family
  // — and its beside-figure line is the median's own
  // explainer, which names the counted set it is the
  // middle of; the plot's caption restates the count,
  // the span and the median beside the dots themselves.
  p("soldPrices\\.countedSales\\[\\]\\.price", "sold.recent-sales"),
  p("soldPrices\\.recordedCount", "sold.recorded-count"),
  // Crime figures
  p("crime\\.crime\\.total", "crime.total"),
  p("crime\\.crime\\.categories\\[\\]\\.count", "crime.category-counts"),
  p("crime\\.crime\\.months\\[\\]\\.count", "crime.monthly-counts"),
  p("crime\\.crime\\.perHead\\.residents", "crime.per-head"),
  p("crime\\.crime\\.perHead\\.per1000", "crime.per-head"),
  p("crime\\.crime\\.englandFigure\\.englandPer1000", "crime.england-comparison"),
  p("crime\\.crime\\.englandFigure\\.multiple", "crime.england-comparison"),
  // The short projection's calibration pair as numbers
  // (BUG-163): the same two figures rows 70–71's lines
  // state, projected in numeric form so the shortlist
  // card's crime cell derives the pill verdict's band —
  // they ride the lines that state them.
  p("short\\.sections\\.crime\\.per1000", "short.crime-per-head"),
  p("short\\.sections\\.crime\\.englandPer1000", "short.crime-england-comparison"),
  // Flood figures
  p("flood\\.flood\\.layers\\[\\]\\.proximity\\[\\]\\.miles", "flood.proximity-miles"),
  // Area figures — heritage / nature
  p("area\\.sections\\.heritage\\.listed\\.countWithin", "area.heritage.listed-count"),
  p("area\\.sections\\.heritage\\.listed\\.within\\[\\]\\.miles", "area.heritage.listed-count"),
  p("area\\.sections\\.heritage\\.listed\\.beyondNearest\\.miles", "area.heritage.listed-count"),
  p("area\\.sections\\.nature\\.places\\[\\]\\.miles", "area.nature.place-miles-count"),
  p(
    "area\\.sections\\.nature\\.places\\[\\]\\.designations\\[\\]\\.miles",
    "area.nature.place-miles-count",
  ),
  p("area\\.sections\\.nature\\.placesWithinCount", "area.nature.place-miles-count"),
  p("area\\.sections\\.nature\\.beyondPlace\\.miles", "area.nature.place-miles-count"),
  p(
    "area\\.sections\\.nature\\.beyondPlace\\.designations\\[\\]\\.miles",
    "area.nature.place-miles-count",
  ),
  p("soldPrices\\.building\\.sales\\[\\]\\.propertyType", "sold.own-sale"),
  p("soldPrices\\.building\\.sales\\[\\]\\.newBuild", "sold.own-sale"),
  p("soldPrices\\.building\\.counted", "sold.building-median"),
  p("area\\.sections\\.nature\\.ancientWoodland\\.nearest\\.miles", "area.nature.ancient-woodland"),
  p(
    "area\\.sections\\.nature\\.ancientWoodland\\.beyondNearest\\.miles",
    "area.nature.ancient-woodland",
  ),
  p("area\\.sections\\.nature\\.priorityHabitat\\.nearest\\.miles", "area.nature.priority-habitat"),
  // Area figures — EPC
  p("area\\.sections\\.epc\\.certificates\\[\\]\\.rating", "area.epc.rating"),
  p("area\\.sections\\.epc\\.certificates\\[\\]\\.assessmentLabel", "area.epc.band"),
  p("area\\.sections\\.epc\\.headlineBand", "area.epc.band"),
  p("area\\.sections\\.councilTax\\.bandDAverageLabel", "area.council-tax.band-d-average"),
  p("area\\.sections\\.epc\\.certificates\\[\\]\\.floorAreaSqM", "area.epc.floor-area"),
  p(
    "area\\.sections\\.epc\\.certificates\\[\\]\\.energyCosts\\.(current|potential)(Annual|Monthly)Pence",
    "area.epc.energy-costs",
  ),
  p("area\\.sections\\.epc\\.certificateCountAtPostcode", "area.epc.certificate-count"),
  p("area\\.sections\\.epc\\.spread\\.certificateCount", "area.epc.spread"),
  p("area\\.sections\\.epc\\.spread\\.rows\\[\\]\\.count", "area.epc.spread"),
  p("area\\.sections\\.epc\\.spread\\.rows\\[\\]\\.bands\\[\\]\\.count", "area.epc.spread"),
  p("area\\.sections\\.epc\\.spread\\.rows\\[\\]\\.bands\\[\\]\\.pct", "area.epc.spread"),
  // Area figures — council tax
  p("area\\.sections\\.councilTax\\.bandDAveragePence", "area.council-tax.band-d-average"),
  p("area\\.sections\\.councilTax\\.components\\[\\]\\.pence", "area.council-tax.components"),
  p("area\\.sections\\.councilTax\\.parish\\.pence", "area.council-tax.components"),
  p("area\\.sections\\.councilTax\\.bands\\[\\]\\.pence", "area.council-tax.bands-table"),
  p("area\\.sections\\.councilTax\\.bands\\[\\]\\.monthlyPence", "area.council-tax.bands-table"),
  p("area\\.sections\\.councilTax\\.bandDMonthlyPence", "area.council-tax.monthly"),
  // Area figures — Census / IMD / air / noise / benefits / solar
  p("area\\.sections\\.census\\.residentsTotal", "area.census.totals"),
  p("area\\.sections\\.census\\.householdsTotal", "area.census.totals"),
  p("area\\.sections\\.census\\.medianAge\\.value", "area.census.median-age"),
  p("area\\.sections\\.census\\.socialRented\\.(count|total|pct)", "area.census.social-rented"),
  p("area\\.sections\\.census\\.tables\\[\\]\\.total", "area.census.table-counts"),
  p("area\\.sections\\.census\\.tables\\[\\]\\.rows\\[\\]\\.count", "area.census.table-counts"),
  p("area\\.sections\\.census\\.tables\\[\\]\\.rows\\[\\]\\.pct", "area.census.table-percentages"),
  p("area\\.sections\\.census\\.tables\\[\\]\\.groups\\[\\]\\.count", "area.census.table-counts"),
  p(
    "area\\.sections\\.census\\.tables\\[\\]\\.groups\\[\\]\\.pct",
    "area.census.table-percentages",
  ),
  p("area\\.sections\\.imd\\.decile", "area.imd.decile"),
  p("area\\.sections\\.imd\\.domains\\[\\]\\.decile", "area.imd.domain-deciles"),
  p("area\\.sections\\.air\\.(no2|pm25|pm10)", "area.air.concentrations"),
  p("area\\.sections\\.air\\.headlineFigure\\.value", "area.air.concentrations"),
  p(
    "area\\.sections\\.air\\.yardsticks\\.pollutants\\[\\]\\.(value|ukLimit|whoGuideline)",
    "area.air.yardsticks",
  ),
  // M6.30 figures — the AQMA block (row 86): the nearest
  // boundary distance and the filed-set count the none
  // line carries.
  p("area\\.sections\\.air\\.aqma\\.(miles|filedCount)", "area.air.aqma"),
  // M6.31 figures — the charging zones section (row
  // 87): the filed-set count and the complete set's date
  // are the family's registered leaves; the scheme's
  // dates serve only inside its date line.
  p("area\\.sections\\.chargingZones\\.(filedCount|setDate)", "area.charging-zones"),
  p("area\\.sections\\.benefits\\.series\\[\\]\\.count", "area.benefits.series-counts"),
  p("area\\.sections\\.benefits\\.series\\[\\]\\.pct", "area.benefits.claimant-pct"),
  p("area\\.sections\\.benefits\\.bases\\.(residents|households)", "area.benefits.bases"),
  p("area\\.sections\\.solar\\.yieldKwhPerKwp", "area.solar.yield"),
  p("area\\.sections\\.solar\\.irradiationKwhM2", "area.solar.irradiation"),
  p(
    "area\\.sections\\.solar\\.basis\\.(peakPowerKwp|slopeDeg|azimuthDeg|systemLossPct|yearMin|yearMax)",
    "area.solar.yield",
  ),
  // Area figures — building safety / broadband / mobile
  p(
    "area\\.sections\\.buildingSafety\\.tribunal\\.decisionCount",
    "area.building-safety.decision-counts",
  ),
  p(
    "area\\.sections\\.broadband\\.(gigabitCapablePct|superfast30Pct|ultrafast100Pct|ultrafast300Pct)",
    "area.broadband.gigabit-pct",
  ),
  p("area\\.sections\\.broadband\\.bands\\[\\]\\.pct", "area.broadband.bands-unclassified"),
  p("area\\.sections\\.broadband\\.unclassifiedPct", "area.broadband.bands-unclassified"),
  p(
    "area\\.sections\\.mobile\\.services\\[\\]\\.(outdoor|indoor)\\.(atLeastOneOperatorPct|allOperatorsPct|noOperatorPct)",
    "area.mobile.operator-pct",
  ),
  // Short-bundle figures
  p("short\\.sections\\.soldPrices\\.ownLastSale\\.price", "sold.own-sale"),
  // The own-sales projection (parity fix batch, item 20):
  // the same recorded-sale facts as the full bundle's
  // ownHistory, registered under the same explainer.
  p("short\\.sections\\.soldPrices\\.ownSales\\[\\]\\.price", "sold.own-sale"),
  p("short\\.sections\\.soldPrices\\.ownSales\\[\\]\\.propertyType", "sold.own-sale"),
  p("short\\.sections\\.soldPrices\\.ownSales\\[\\]\\.newBuild", "sold.own-sale"),
  p("short\\.sections\\.soldPrices\\.median\\.value", "short.sold-median"),
  p("short\\.sections\\.soldPrices\\.median\\.counted", "sold.counted-count-span"),
  p("short\\.sections\\.soldPrices\\.buildingMedian\\.value", "short.sold-median"),
  p("short\\.sections\\.soldPrices\\.buildingMedian\\.counted", "sold.counted-count-span"),
  p("short\\.sections\\.crime\\.total", "short.crime-total-asb"),
  p("short\\.sections\\.crime\\.asb\\.count", "short.crime-total-asb"),
  p("short\\.sections\\.heritage\\.listed\\.countWithin", "area.heritage.listed-count"),
  p("short\\.sections\\.heritage\\.listed\\.nearest\\.miles", "area.heritage.listed-count"),
  p("short\\.sections\\.nature\\.placesWithinCount", "area.nature.place-miles-count"),
  p("short\\.sections\\.nature\\.nearestPlace\\.miles", "area.nature.place-miles-count"),
  p(
    "short\\.sections\\.nature\\.nearestPlace\\.designations\\[\\]\\.miles",
    "area.nature.place-miles-count",
  ),
  p(
    "short\\.sections\\.nature\\.priorityHabitat\\.typesWithin\\[\\]",
    "area.nature.priority-habitat",
  ),
  p(
    "area\\.sections\\.nature\\.priorityHabitat\\.typesWithin\\[\\]",
    "area.nature.priority-habitat",
  ),
  p("soldPrices\\.(recentSales|ownHistory|countedSales)\\[\\]\\.propertyType", "sold.own-sale"),
  p("soldPrices\\.(recentSales|ownHistory|countedSales)\\[\\]\\.newBuild", "sold.own-sale"),
  p("short\\.sections\\.flood\\.layers\\[\\]\\.coveringLabel", "short.flood-labels"),
  p("flood\\.flood\\.layers\\[\\]\\.(covering|remainder)\\.displayLabel", "flood.label"),
  p("flood\\.flood\\.layers\\[\\]\\.proximity\\[\\]\\.displayLabel", "flood.label"),
  p("short\\.sections\\.epc\\.headlineBand", "short.epc-headline-band"),
  p("short\\.sections\\.epc\\.headlineAssessmentLabel", "short.epc-headline-band"),
  p("short\\.sections\\.councilTax\\.bandDAverageLabel", "short.council-tax-line"),
  p(
    "short\\.sections\\.nature\\.ancientWoodland\\.nearest\\.miles",
    "area.nature.ancient-woodland",
  ),
  p(
    "short\\.sections\\.nature\\.ancientWoodland\\.beyondNearest\\.miles",
    "area.nature.ancient-woodland",
  ),
  p(
    "short\\.sections\\.nature\\.priorityHabitat\\.nearest\\.miles",
    "area.nature.priority-habitat",
  ),
  p("short\\.sections\\.air\\.headlineFigure\\.value", "short.air-noise"),
  p("short\\.sections\\.broadband\\.gigabitCapablePct", "area.broadband.gigabit-pct"),
  p("short\\.sections\\.nearby\\.categories\\[\\]\\.nearest\\.miles", "nearby.distance-miles"),
  p("short\\.sections\\.nearby\\.categories\\[\\]\\.countWithin", "nearby.count-within"),
  p("short\\.sections\\.constraints\\..*\\.nearest\\.miles", "area.polygon-miles"),
  p("short\\.sections\\.constraints\\..*\\.beyondNearest\\.miles", "area.polygon-miles"),
  p("area\\.sections\\.constraints\\..*\\.nearest\\.miles", "area.polygon-miles"),
  p("area\\.sections\\.constraints\\..*\\.beyondNearest\\.miles", "area.polygon-miles"),
  p("area\\.sections\\.heritage\\.monuments\\.nearest\\.miles", "area.polygon-miles"),
  p("area\\.sections\\.heritage\\.monuments\\.beyondNearest\\.miles", "area.polygon-miles"),
  // M6.21 figures — brownfield sites, the new heritage
  // layers, EPC improvements
  p(
    "area\\.sections\\.constraints\\.brownfield\\.countWithin",
    "area.constraints.brownfield-sites",
  ),
  p(
    "area\\.sections\\.constraints\\.brownfield\\.within\\[\\]\\.(miles|hectares|minimumNetDwellings|maximumNetDwellings)",
    "area.constraints.brownfield-sites",
  ),
  p(
    "area\\.sections\\.constraints\\.brownfield\\.beyondNearest\\.(miles|hectares|minimumNetDwellings|maximumNetDwellings)",
    "area.constraints.brownfield-sites",
  ),
  p(
    "short\\.sections\\.constraints\\.brownfield\\.countWithin",
    "area.constraints.brownfield-sites",
  ),
  p(
    "short\\.sections\\.constraints\\.brownfield\\.nearest\\.(miles|hectares|minimumNetDwellings|maximumNetDwellings)",
    "area.constraints.brownfield-sites",
  ),
  p(
    "area\\.sections\\.heritage\\.(worldHeritageSites|battlefields|protectedWrecks|worldHeritageBufferZones)\\.(nearest|beyondNearest)\\.miles",
    "area.heritage.new-layers",
  ),
  p(
    "area\\.sections\\.epc\\.certificates\\[\\]\\.improvements\\.steps\\[\\]\\.(typicalSavingPence|typicalSavingLabel|indicativeCost|energyRatingAfter|environmentalRatingAfter)",
    "area.epc.improvements",
  ),
  // M6.26 figures — the construction descriptions (the
  // U-value rides as text inside them; the block's lines
  // are covered by the line allowance).
  p(
    "area\\.sections\\.epc\\.certificates\\[\\]\\.construction\\.groups\\[\\]\\.descriptions\\[\\]",
    "area.epc.construction",
  ),
  // M6.22 figures — live flood warnings (the severity
  // level is the EA's numbered scale; the overflow count
  // is ours, named in its own line).
  p("flood\\.flood\\.liveWarnings\\.warnings\\[\\]\\.severityLevel", "flood.live-warnings"),
  p("flood\\.flood\\.liveWarnings\\.overflowCount", "flood.live-warnings"),
  // M6.27 figures — the recorded defences block (rows
  // 81–82). Distances ride the flood proximity family, as
  // every flood distance does.
  p("flood\\.flood\\.defences\\.defences\\[\\]\\.miles", "flood.proximity-miles"),
  p("flood\\.flood\\.defences\\.totalWithin", "flood.defences"),
  p("flood\\.flood\\.defences\\.caveat", "flood.defences"),
  p("flood\\.flood\\.defences\\.defences\\[\\]\\.maintainer", "flood.defences"),
  p("flood\\.flood\\.defences\\.defences\\[\\]\\.condition", "flood.defences"),
  p("flood\\.flood\\.defences\\.defences\\[\\]\\.designSop", "flood.defences-sop"),
  p("flood\\.flood\\.defences\\.defences\\[\\]\\.currentSop", "flood.defences-sop"),
  p("flood\\.flood\\.defences\\.defences\\[\\]\\.designSopQuality", "flood.defences-sop"),
  // M6.28 figures — the climate outlook block (rows
  // 83–84). The scenario lines carry their epoch years as
  // their own explanation; the block's fence and caveat
  // are the flood.climate family's lines; the band's
  // display label rides the flood label family, as every
  // flood band label does.
  p("flood\\.flood\\.climate\\.sources\\[\\]\\.scenarioLine", "flood.climate-scenario"),
  p("flood\\.flood\\.climate\\.basisLine", "flood.climate"),
  p("flood\\.flood\\.climate\\.caveatLine", "flood.climate"),
  p("flood\\.flood\\.climate\\.sources\\[\\]\\.band\\.displayLabel", "flood.label"),
  p(
    "short\\.sections\\.flood\\.liveWarnings\\.warnings\\[\\]\\.severityLevel",
    "short.flood-live-warnings",
  ),
  p("short\\.sections\\.flood\\.liveWarnings\\.overflowCount", "short.flood-live-warnings"),
];

// Values that are not figures at all: dates, identifiers,
// names, postcodes, coordinates, structural labels (state /
// kind / rung / depth / grain), source attributions and
// lines that carry no figure of their own beyond the ones
// registered above. A path here is an explicit exemption,
// reviewed like a census entry — never a silent skip.
export const NOT_A_FIGURE_ALLOWLIST: RegExp[] = [
  // Structural scalars on every bundle. M6.33 (DRAFT
  // state — the integration re-verifies): sixthForm, the
  // secondary places' filed-flag marker (M6.33, D51/D64),
  // rides this group beside selective — a filed boolean
  // (or its null absence), not a figure; the category's
  // distances ride the nearby.distance-miles family and
  // its type-as-filed detail rides the names group below,
  // so the step adds no census family (the totals stand
  // at 88 families / 55 hard). M6.34 adds low to this
  // group: a destinations share's low flag is the
  // release's publication marker for that share (a
  // positive share under 0.5%) — a structural state of
  // the figure, whose value leaf is registered (rows
  // 89–94).
  /(^|\.)(rung|kind|state|depth|grain|pointState|pctState|numberState|calculated|predicted|additionalProprietor|parishAveraged|isSingleFlat|isHomeBuilding|allOperatorsPublished|councilPublishes|selective|sixthForm|partOf|inside|mounting|pvTechnology|radiationDb|monthlyLabelPence|bandDMonthlyLabel|maintainerRecorded|low)$/,
  // Dates and date-like labels. M6.34 adds cohortYear:
  // a destinations stage's cohort label ("2023/24") is
  // the cohort's name — its count and shares are the
  // registered figures (rows 89–94), and every
  // beside-figure line carries the year in words.
  /(^|\.)(date|saleDate|registrationDate|incorporationDate|decisionDate|decisionDateLabel|sourceDate|loadedAt|month|monthLabel|windowFrom|windowTo|spanFrom|spanTo|taxYear|year|snapshot|edition|windowLine|spanLine|fromLabel|toLabel|loadState|pollutant|checkedAt|timeRaised|cohortYear)$/,
  // Identifiers and codes that name, not measure
  /(^|\.)(postcode|id|assetId|listEntryId|certificateNumber|titleNumber|companyNumber|caseRef|buildingKey|cellRef|lsoaCode|msoaCode|code|slug|category|layer|series|service|sourceKind|dataset|tenure|proprietorshipCategory|countryIncorporated|key|reference|sequence)$/,
  // Names, labels and publisher wording (the words, not figures)
  /(^|\.)(name|label|title|heading|band|potentialBand|grade|type|typeLabel|dwellingType|assessmentType|authority|council|msoaName|lsoaName|unit|building|habitat|detail|coveringDetail|dayBand|nightBand|summary|propertyText|companyName|proprietorName|status|planningPermissionStatus|kindLine|group|groups|severity|areaDescription|riverOrSea|message|protectionType|watercourse)$/,
  // Lines, explainers, definitions and source lines: the
  // census's own subject matter — their presence is what
  // direction one asserts; they are text, not figures.
  /(Line|line|explainer|definition|howWeCheck|basisLabel|sourceLine|sourceName|reason|rights|localListsLine|coverageLine|placesLine|designationsLine|grainLine|attributionLine|snapshotLine|windowLine|totalLine|staleLine|beyondLine|insideLine|ownExplainer|calibrationExplainer|designSopExplainer|currentSopExplainer|address|street|town|locality|labelPence|currentAnnualLabel|currentMonthlyLabel|potentialAnnualLabel|potentialMonthlyLabel|url|link|href|recentLabel|coveringDefinition)$/,
  // The crime bundle's filed basis string: the publisher's
  // artefact travelling verbatim (the prep's second-
  // direction clearance, section 3) — text, not a figure.
  /\.basis$/,
  // SIC codes: the filed codes themselves are identifiers
  // of a classification; their EXPLAINER is the census
  // figure-line (row 55), asserted in direction one.
  /\.sicCodes\[\]$/,
  // The climate source discriminator (M6.28): which of
  // the two scenario products a block entry serves — a
  // structural name, not a figure.
  /^flood\.flood\.climate\.sources\[\]\.source$/,
  // The yardstick case label (M6.29): which of the
  // three position families a figure falls in — a
  // labelled state, not a figure; its beside-figure
  // lines are the census family (area.air.yardsticks),
  // asserted in direction one.
  /^area\.sections\.air\.yardsticks\.pollutants\[\]\.position$/,
  // The AQMA declared-pollutant words (M6.30): the
  // filed codes composed into words in the brain — the
  // names of what was declared for the area, in the
  // name/label class, not figures.
  /^area\.sections\.air\.aqma\.pollutants\[\]$/,
  // The charging-zone scheme register facts (M6.31):
  // the filed class letter and family discriminator are
  // classification identifiers, the operator is a name,
  // and the checker landing and its label are an address
  // and its words — none is a figure. The scheme's dates
  // and the set's count are registered figures (row 87).
  /^area\.sections\.chargingZones\.scheme\.(class|family|operator|checkerUrl|checkerLabel)$/,
  // The industrial-sites block's filed register facts
  // (M6.32): the data year is the vintage's name (the
  // block's lines carry it as a label, as the crime
  // window's years do), the permit reference is the
  // register's own identifier — decision D62 serves it —
  // the operator, address, postcode, activity and sector
  // fields are the filed register's words served
  // verbatim, the below-threshold entries are substance
  // NAMES (their quantities were never published), and
  // the no-returns marker is a structural state. The
  // quantities, thresholds and distances are registered
  // figures (row 88).
  /^nearby\.industrialSites\.dataYear$/,
  /^nearby\.industrialSites\.sites\[\]\.(permitId|operator|siteAddress|sitePostcode|activityDescription|sector|subSector|noAirReturns)$/,
  /^nearby\.industrialSites\.sites\[\]\.belowThreshold\[\]$/,
  /^nearby\.industrialSites\.sites\[\]\.releases\[\]\.substance$/,
  // The secondary places' URN (M6.34): the register's
  // own identifier for the school — the key the
  // destinations join stands on, served so the row can
  // be traced to the register — an identifier, not a
  // figure. The destinations stages' figures are
  // registered (rows 89–94).
  /^nearby\.categories\[\]\.places\[\]\.urn$/,
  // The nearby places' filed coordinates (M8.1): the
  // Section 5 map's geometry, added to the nearby answer
  // by that step's authorised re-pin — positions, not
  // figures; they are never printed as numbers anywhere
  // in the product (a place's distance rides the
  // nearby.distance-miles family, as before).
  /^nearby\.categories\[\]\.(places\[\]|beyondNearest)\.(latitude|longitude)$/,
  // The flood maps' geometry (M8.3): the picture frame's
  // bounds and the drawn shapes' and street lines'
  // coordinates in the flood bundle's maps sibling —
  // positions, not figures, on the M8.1 coordinates
  // precedent; they are never printed as numbers anywhere
  // in the product (the layers' findings ride their own
  // registered families, as before). The whole subtree is
  // geometry and filed names only, by construction.
  /^flood\.flood\.maps\./,
  // The resolution's own address parts and counts of
  // addresses (the census row 1 watch: not brain figures).
  /^address\./,
  /\.addresses\[\]\./,
];

function isLeaf(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

// Walk a served bundle and return the concrete paths of
// every leaf that is neither a registered figure nor on
// the not-a-figure allowlist. Null leaves carry no figure
// and are skipped (an absence is a named state, asserted
// elsewhere); every non-null primitive must be accounted
// for.
export function findUnregisteredLeaves(bundle: unknown, root: string): string[] {
  const unregistered: string[] = [];
  const walk = (value: unknown, concrete: string, normalised: string) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${concrete}[${index}]`, `${normalised}[]`));
      return;
    }
    if (typeof value === "object" && value !== null) {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        walk(child, `${concrete}.${key}`, `${normalised}.${key}`);
      }
      return;
    }
    if (!isLeaf(value) || value === null) return;
    if (FIGURE_PATH_PATTERNS.some(({ pattern }) => pattern.test(normalised))) return;
    if (NOT_A_FIGURE_ALLOWLIST.some((pattern) => pattern.test(normalised))) return;
    unregistered.push(concrete);
  };
  walk(bundle, root, root);
  return unregistered;
}
