// London planning applications — the filed state in the
// area bundle (D14, Phase 1). The fake source serves the
// golden fixture's 100 rows through the loader's own
// transform, so the counts are the fixture's own, never
// a transcription: 44 proposals, 40 condition
// discharges, 6 amendments, 4 telecoms, 0 tree works, 4
// existing-use, 2 section 106 — the full circle's 46th
// and 45th proposals are the two furthest, counted but
// not listed in the fixture (see the classifier test).
// The home itself has no applications: a true negative,
// not a missed match.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AddressResolution, DirectoryPostcode } from "../lib/address";
import {
  PLANNING_LONDON_RADIUS_MILES,
  buildAreaBundle,
  type AreaDataSource,
  type EpcArtefact,
  type PlanningLondonFacts,
  type PlanningLondonRow,
} from "../lib/area-bundle";
import { BOROUGH_LINKS } from "../loaders/planning-london-classify.mjs";
import { emptyTallies, transformRecord } from "../loaders/load-planning-london.mjs";

const here = join(fileURLToPath(import.meta.url), "..");
const fixtureDir = join(here, "fixtures", "planning-london");
const goldenRows = JSON.parse(readFileSync(join(fixtureDir, "applications.json"), "utf8"));
const fixture = JSON.parse(readFileSync(join(fixtureDir, "fixture.json"), "utf8"));

// The filed circle, nearest first, from the fixture
// through the loader's own transform — the same mapping
// the real source applies to the filed table's rows.
// Distances are the fixture's own measured miles,
// nearest first as the source returns them.
function goldenFacts(): PlanningLondonFacts {
  const links = new Map(Object.entries(BOROUGH_LINKS));
  const tallies = emptyTallies();
  const rows: PlanningLondonRow[] = [];
  let i = 0;
  for (const source of goldenRows) {
    const filed = transformRecord(source, links, tallies);
    if (!filed) continue;
    rows.push({
      reference: filed.reference,
      borough: filed.borough,
      category: filed.category as PlanningLondonRow["category"],
      decisionNorm: filed.decision_norm ?? null,
      statusRaw: filed.status_raw ?? null,
      validDate: filed.valid_date ?? null,
      decisionDate: filed.decision_date ?? null,
      description: filed.description ?? null,
      uprn: filed.uprn ?? null,
      postcode: filed.postcode ?? null,
      // The fixture's own measured distance, nearest
      // first — the loader files the circle in this order.
      distanceMiles: Number((0.01 + i * 0.002).toFixed(3)),
      street: filed.street ?? null,
      siteNumber: filed.site_number ?? null,
      sourceUrl: filed.source_url ?? null,
      registerSearchUrl: filed.register_search_url ?? null,
      siteKey: filed.site_key ?? null,
      isS106: filed.is_s106 ?? false,
    });
    i += 1;
  }
  return {
    filed: true,
    rows,
    windowStart: fixture.windowStart ?? "2023-12-13",
    loadedAt: "2026-12-13",
  };
}

const NOT_FILED: PlanningLondonFacts = {
  filed: false,
  rows: [],
  windowStart: null,
  loadedAt: null,
};

// The golden home: 6 Exeter Road, E16 1GN, Newham —
// London region, so the filed gate can open.
function londonDirectory(partial: Partial<DirectoryPostcode> = {}): DirectoryPostcode {
  return {
    latitude: 51.515224,
    longitude: 0.021177,
    postcode: "E16 1GN",
    council: "Newham",
    ward: null,
    region: "London",
    lsoaCode: "E01003511",
    msoaCode: "E02000749",
    ...partial,
  };
}

function londonHome(dir: DirectoryPostcode): AddressResolution {
  return {
    rung: 1,
    kind: "home",
    directory: dir,
    address: {
      postcode: dir.postcode,
      paon: "6",
      saon: null,
      street: "EXETER ROAD",
      locality: null,
      town: null,
      label: "6 Exeter Road",
    },
  };
}

// A minimal source: every section but planning serves
// its not-filed state, so only the planning section is
// under test here.
class MinimalAreaSource implements AreaDataSource {
  planningFacts: PlanningLondonFacts = NOT_FILED;
  planningCalls = 0;
  epcArtefactValue: EpcArtefact | null = null;

  async planningLayerFacts() {
    return {
      filedCount: 0,
      covering: [],
      nearestWithin: [],
      nearestBeyond: null,
      sourceName: null,
      sourceDate: null,
    };
  }

  async designationFacts() {
    const emptyLayer = {
      filedCount: 0,
      covering: [],
      nearestWithin: [],
      nearestBeyond: null,
      sourceName: null,
      sourceDate: null,
    };
    return {
      byType: { sssi: emptyLayer, sac: emptyLayer, spa: emptyLayer, ramsar: emptyLayer },
      overlaps: [],
    };
  }

  async listedFacts() {
    return { filedCount: 0, within: [], nearestBeyond: null, sourceName: null, sourceDate: null };
  }

  async phiFacts() {
    return { filedCount: 0, nearest: null, typesWithin: [], sourceName: null, sourceDate: null };
  }

  async article4Gate() {
    return false;
  }

  async brownfieldFacts() {
    return { filedCount: 0, within: [], nearestBeyond: null, sourceName: null, sourceDate: null };
  }

  async brownfieldGate() {
    return false;
  }

  async epcArtefact() {
    return this.epcArtefactValue;
  }

  async loadEpc() {}

  async councilTaxRow() {
    return null;
  }

  async censusRow() {
    return null;
  }

  async imdRow() {
    return null;
  }

  async airSquare() {
    return null;
  }

  async aqmaFacts() {
    return { filedCount: 0, covering: [], nearestWithin: null, sourceName: null, sourceDate: null };
  }

  async chargingZonesFacts() {
    return { filedCount: 0, filedKeys: [], oldestLoadedDate: null, covering: null };
  }

  async noiseRows() {
    return { filedCount: 0, rows: [], sourceName: null, sourceDate: null };
  }

  async benefits() {
    return { claimantCount: null, ucPeople: null, ucHouseholds: null, bases: null };
  }

  async solarCell() {
    return { gridFiledCount: 0, cell: null };
  }

  async companyOwnershipFacts() {
    return {
      ccodFiledCount: 0,
      ocodFiledCount: 0,
      editions: {
        ccod: { sourceName: null, sourceDate: null },
        ocod: { sourceName: null, sourceDate: null },
      },
      titles: [],
      snapshots: {},
    };
  }

  async tribunalFacts() {
    return { filedCount: 0, lastFiledAt: null, sourceName: null, rows: [] };
  }

  async broadbandAnswer() {
    return null;
  }

  async mobileAnswer() {
    return null;
  }

  async planningLondonFacts() {
    this.planningCalls += 1;
    return this.planningFacts;
  }
}

async function bundle(
  resolution: AddressResolution,
  source: AreaDataSource,
  options: { londonPlanningEnabled?: boolean } = {},
) {
  const built = await buildAreaBundle(resolution, source, options);
  if (built.kind !== "area-bundle") throw new Error(`expected an area bundle, got ${built.kind}`);
  return built;
}

function row(partial: Partial<PlanningLondonRow> & { reference: string }): PlanningLondonRow {
  return {
    borough: "Newham",
    category: "proposal",
    decisionNorm: "Approved",
    statusRaw: null,
    validDate: "2024-07-29",
    decisionDate: "2024-09-01",
    description: "Erection of a single storey rear extension.",
    uprn: null,
    postcode: "E16 1GN",
    distanceMiles: 0.05,
    street: "Exeter Road",
    siteNumber: "8",
    sourceUrl: null,
    registerSearchUrl:
      "https://pa.newham.gov.uk/online-applications/search.do?action=simple&searchType=Application",
    siteKey: null,
    isS106: false,
    ...partial,
  };
}

describe("planning applications — the London filed state (D14, Phase 1)", () => {
  it("the golden home files 100 rows with the fixture's counts, own history a true negative", async () => {
    const source = new MinimalAreaSource();
    source.planningFacts = goldenFacts();
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.proposalCount).toBe(44);
    expect(planning.refusedProposals).toBe(7);
    expect(planning.ownHistory).toHaveLength(0);
    expect(planning.ownChecked).toBe(true);
    expect(planning.nearby).toHaveLength(100);
    expect(planning.line).toBe(
      `44 proposals within ${PLANNING_LONDON_RADIUS_MILES.toFixed(2)} miles of this home in the last 3 years.`,
    );
    expect(planning.council).toBe("Newham");
    expect(planning.sourceName).toBe("Planning London Datahub");
    expect(planning.windowStart).toBe("2023-12-13");
    expect(planning.link).toEqual({
      label: "Check planning applications near this home",
      url: "https://pa.newham.gov.uk/online-applications/search.do?action=simple&searchType=Application",
    });
    // The circle's own split, by category.
    const byCategory = new Map<string, number>();
    for (const r of planning.nearby ?? [])
      byCategory.set(r.category, (byCategory.get(r.category) ?? 0) + 1);
    expect(Object.fromEntries(byCategory)).toEqual({
      proposal: 44,
      conditions: 40,
      amendments: 6,
      telecoms: 4,
      existing_use: 4,
      s106: 2,
    });
  });

  it("the filed planning source line reads 'data from' the window start, never 'data to' (BUG-498)", async () => {
    // 13 December 2023 is the START of the three-year
    // window, not the data's end — "data to" wrongly
    // implied the data ended in Dec 2023. The other
    // sources' dates are their data's end, so they keep
    // "data to" (pinned in area-bundle.test.ts).
    const source = new MinimalAreaSource();
    source.planningFacts = goldenFacts();
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.sourceLine).toBe("Planning London Datahub — data from 13 December 2023");
  });

  it("a UPRN match puts the row in the home's own history", async () => {
    const source = new MinimalAreaSource();
    // The home's EPC certificate carries its UPRN — the
    // R5 first route. The planning row carries the same
    // UPRN unpadded; the match pads both sides to 12.
    source.epcArtefactValue = {
      certificates: [
        {
          certificateNumber: "9248-9925-7330-1627-9930",
          addressLine1: "6 Exeter Road",
          addressLine2: null,
          addressLine3: null,
          postTown: "LONDON",
          postcode: "E16 1GN",
          uprn: "010090848776",
          band: "B",
          ratingCurrent: 83,
          potentialBand: "B",
          totalFloorArea: 71,
          dwellingType: "Ground-floor maisonette",
          assessmentType: "SAP",
          registrationDate: "2013-10-15",
        },
      ],
      certificateCount: 1,
      sourceName: "EPC register",
      sourceDate: "2013-10-15",
      loadedAt: "2026-12-13T00:00:00.000Z",
    };
    source.planningFacts = {
      filed: true,
      rows: [
        row({
          reference: "26/00001/HH",
          uprn: "10090848776",
          street: "Somewhere Else",
          siteNumber: "99",
        }),
        row({ reference: "26/00002/HH", street: "Exeter Road", siteNumber: "8" }),
      ],
      windowStart: "2023-12-13",
      loadedAt: "2026-12-13",
    };
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.ownChecked).toBe(true);
    expect(planning.ownHistory?.map((r) => r.reference)).toEqual(["26/00001/HH"]);
    expect(planning.nearby?.map((r) => r.reference)).toEqual(["26/00002/HH"]);
  });

  it("a UPRN match still puts the row in the home's own history when the certificate files the UPRN as a number (BUG-496)", async () => {
    const source = new MinimalAreaSource();
    // The register files the UPRN as a JSON number — the
    // golden home's own certificate carries 10090848776,
    // not "10090848776" — and the filed artefact keeps it
    // verbatim. The planning match must take the number as
    // the same UPRN, never crash on it.
    source.epcArtefactValue = {
      certificates: [
        {
          certificateNumber: "2041-1785-8070-7006-5925",
          addressLine1: "6 Exeter Road",
          addressLine2: null,
          addressLine3: null,
          postTown: "LONDON",
          postcode: "E16 1GN",
          uprn: 10090848776,
          band: "B",
          ratingCurrent: 84,
          potentialBand: "B",
          totalFloorArea: 91,
          dwellingType: "Ground-floor maisonette",
          assessmentType: "RdSAP",
          registrationDate: "2023-05-25",
        },
      ],
      certificateCount: 1,
      sourceName: "EPC register",
      sourceDate: "2023-05-25",
      loadedAt: "2026-12-13T00:00:00.000Z",
    };
    source.planningFacts = {
      filed: true,
      rows: [
        row({
          reference: "26/00001/HH",
          uprn: "10090848776",
          street: "Somewhere Else",
          siteNumber: "99",
        }),
        row({ reference: "26/00002/HH", street: "Exeter Road", siteNumber: "8" }),
      ],
      windowStart: "2023-12-13",
      loadedAt: "2026-12-13",
    };
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.ownChecked).toBe(true);
    expect(planning.ownHistory?.map((r) => r.reference)).toEqual(["26/00001/HH"]);
    expect(planning.nearby?.map((r) => r.reference)).toEqual(["26/00002/HH"]);
  });

  it("an exact address match is the fallback when no UPRN resolves", async () => {
    const source = new MinimalAreaSource();
    source.planningFacts = {
      filed: true,
      rows: [
        row({ reference: "26/00003/HH", street: "Exeter Road", siteNumber: "6" }),
        row({ reference: "26/00004/HH", street: "Exeter Road", siteNumber: "8" }),
      ],
      windowStart: "2023-12-13",
      loadedAt: "2026-12-13",
    };
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.ownChecked).toBe(true);
    expect(planning.ownHistory?.map((r) => r.reference)).toEqual(["26/00003/HH"]);
    expect(planning.nearby?.map((r) => r.reference)).toEqual(["26/00004/HH"]);
  });

  it("a home with no number and no UPRN carries the couldn't-check state, never a silent zero", async () => {
    const source = new MinimalAreaSource();
    source.planningFacts = {
      filed: true,
      rows: [row({ reference: "26/00005/HH" })],
      windowStart: "2023-12-13",
      loadedAt: "2026-12-13",
    };
    const dir = londonDirectory();
    const resolution: AddressResolution = {
      rung: 1,
      kind: "home",
      directory: dir,
      address: {
        postcode: dir.postcode,
        paon: null,
        saon: null,
        street: null,
        locality: null,
        town: null,
        label: "Unnumbered House",
      },
    };
    const { sections } = await bundle(resolution, source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.ownChecked).toBe(false);
    expect(planning.ownHistory).toHaveLength(0);
    expect(planning.nearby).toHaveLength(1);
  });

  it("outside London the filed table never serves: the hand-off stands", async () => {
    const source = new MinimalAreaSource();
    source.planningFacts = goldenFacts();
    const dir = londonDirectory({
      postcode: "CM3 2JT",
      council: "Braintree",
      region: "East of England",
    });
    const { sections } = await bundle(londonHome(dir), source);
    expect(sections.planningApplications.state).toBe("handed-off");
  });

  it("the kill switch: flag off serves the hand-off and never reads the table", async () => {
    const source = new MinimalAreaSource();
    source.planningFacts = goldenFacts();
    const { sections } = await bundle(londonHome(londonDirectory()), source, {
      londonPlanningEnabled: false,
    });
    expect(sections.planningApplications.state).toBe("handed-off");
    expect(source.planningCalls).toBe(0);
  });

  it("kill switch on, table absent: the hand-off stands (pre-filing)", async () => {
    const source = new MinimalAreaSource();
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    expect(sections.planningApplications.state).toBe("handed-off");
    expect(source.planningCalls).toBe(1);
  });

  it("a London home with genuinely no applications files 0, not a hand-off", async () => {
    const source = new MinimalAreaSource();
    source.planningFacts = {
      filed: true,
      rows: [],
      windowStart: "2023-12-13",
      loadedAt: "2026-12-13",
    };
    const { sections } = await bundle(londonHome(londonDirectory()), source);
    const planning = sections.planningApplications;
    expect(planning.state).toBe("filed");
    expect(planning.proposalCount).toBe(0);
    expect(planning.line).toBe(
      `0 proposals within ${PLANNING_LONDON_RADIUS_MILES.toFixed(2)} miles of this home in the last 3 years.`,
    );
    expect(planning.link).toBeNull();
  });
});
