// Planning London classifiers — the category mapping,
// decision normalisation and record helpers pinned to
// the evidence (design doc §3/§4/§6/§7). The golden
// 100-row fixture proves the mapping end to end; the
// classifier-rows fixture proves each edge in isolation.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BOROUGH_LINKS,
  GLA_AUTHORITIES_URL,
  EXCLUDED_SUFFIXES,
  classifyRecord,
  isJunkCentroid,
  normaliseDecision,
  normaliseUprn,
  parseDatahubDate,
  referenceSuffix,
  siteKeyFor,
  sourceUrlOrNull,
  windowStartDdMmYyyy,
} from "../loaders/planning-london-classify.mjs";

const here = join(fileURLToPath(import.meta.url), "..");
const fixtureDir = join(here, "fixtures", "planning-london");
const goldenRows = JSON.parse(readFileSync(join(fixtureDir, "applications.json"), "utf8"));
const edgeRows = JSON.parse(readFileSync(join(fixtureDir, "classifier-rows.json"), "utf8"));
const edgeByRef = new Map(edgeRows.map((r: { lpa_app_no: string }) => [r.lpa_app_no, r] as const));

function categoryOf(ref: string) {
  return classifyRecord(edgeByRef.get(ref)).category;
}

describe("planning-london classifiers — the golden circle", () => {
  it("maps the 100 golden rows to the verified split (PREHH included)", () => {
    const counts: Record<string, number> = {};
    for (const row of goldenRows) {
      const c = classifyRecord(row);
      expect(c.category, `${row.lpa_app_no} dropped as ${c.dropReason}`).not.toBeNull();
      counts[c.category as string] = (counts[c.category as string] ?? 0) + 1;
    }
    // The full circle is 102 records / 46 proposals; the
    // fixture holds 100 rows (the two furthest proposals
    // are counted but not listed), so 44 here.
    expect(counts).toEqual({
      proposal: 44,
      conditions: 40,
      amendments: 6,
      telecoms: 4,
      existing_use: 4,
      s106: 2,
    });
  });

  it("counts exactly 7 refused proposals — the sample's refusal note", () => {
    let refused = 0;
    for (const row of goldenRows) {
      const c = classifyRecord(row);
      if (c.category !== "proposal") continue;
      if (normaliseDecision(row.decision, row.status).norm === "Refused") refused += 1;
    }
    expect(refused).toBe(7);
  });

  it("parses every golden date", () => {
    for (const row of goldenRows) {
      if (row.valid_date) expect(parseDatahubDate(row.valid_date)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      if (row.decision_date)
        expect(parseDatahubDate(row.decision_date)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe("planning-london classifiers — each category", () => {
  it("proposals: full, householder, lawful proposed use and every prior approval", () => {
    expect(categoryOf("26/00100/FUL")).toBe("proposal");
    expect(categoryOf("26/00101/HH")).toBe("proposal");
    expect(categoryOf("26/00102/CLP")).toBe("proposal");
    expect(categoryOf("26/00103/PNH")).toBe("proposal");
  });

  it("PREHH is a proposal — the founder's ruling, 13 Dec 2026", () => {
    // With its full-type ("Prior Approval: Larger Home
    // Extension") and without it (null full-type): both
    // are substantive prior approvals, not pre-application
    // advice. The approved prep omitted them; the ruling
    // reversed it, and the exclusion constant is empty.
    expect(EXCLUDED_SUFFIXES).toEqual([]);
    expect(categoryOf("26/00435/PREHH")).toBe("proposal");
    expect(categoryOf("25/01789/PREHH")).toBe("proposal");
  });

  it("conditions: discharge full-types and the AOD/CON/S73 suffix fallback", () => {
    expect(categoryOf("25/01827/AOD")).toBe("conditions");
    expect(categoryOf("25/01833/AOD")).toBe("conditions");
    expect(categoryOf("26/00104/S73")).toBe("conditions");
    expect(categoryOf("26/00105/S73")).toBe("conditions");
  });

  it("amendments: non-material full-types and the NONMAT/NMA fallback", () => {
    expect(categoryOf("25/01692/NONMAT")).toBe("amendments");
    expect(categoryOf("26/00106/NMA")).toBe("amendments");
  });

  it("trees and telecoms: full-type and the TPO / TEL / PRICOM fallback", () => {
    expect(categoryOf("26/00107/TPO")).toBe("trees");
    expect(categoryOf("26/00108/TPO")).toBe("trees");
    expect(categoryOf("26/00316/TEL")).toBe("telecoms");
    expect(categoryOf("26/00109/PRICOM")).toBe("telecoms");
  });

  it("existing use stays out of the nearby lists; S106 is a tag, not a list item", () => {
    expect(categoryOf("24/00700/CLE")).toBe("existing_use");
    expect(categoryOf("24/00701/191")).toBe("existing_use");
    expect(categoryOf("25/00001/S106")).toBe("s106");
  });

  it("licences and appeals are dropped, counted by reason", () => {
    expect(classifyRecord(edgeByRef.get("25/00002/LIC"))).toEqual({
      category: null,
      dropReason: "licence",
    });
    expect(classifyRecord(edgeByRef.get("26/00110/FUL"))).toEqual({
      category: null,
      dropReason: "appeal",
    });
  });

  it("a numeric-only reference with no full-type defaults to proposal, flagged", () => {
    const c = classifyRecord(edgeByRef.get("24/00123"));
    expect(c.category).toBe("proposal");
    expect(c.unclassifiable).toBe(true);
  });
});

describe("planning-london classifiers — decisions", () => {
  it("normalises the pinned vocabulary to plain words", () => {
    expect(normaliseDecision("Approved", "Decided").norm).toBe("Approved");
    expect(normaliseDecision("REFUSED", "Decided").norm).toBe("Refused");
    expect(normaliseDecision("REF", "Decided").norm).toBe("Refused");
    expect(normaliseDecision("WDN", "Decided").norm).toBe("Withdrawn");
    expect(normaliseDecision("Not Required", "Decided").norm).toBe("Not required");
    expect(normaliseDecision("No Objection to Proposal (OBS only)", "Decided").norm).toBe(
      "No objection",
    );
    expect(normaliseDecision("Split Decision", "Decided").norm).toBe("Split decision");
    expect(normaliseDecision("Unknown", "Decided").norm).toBe("Status not recorded");
    expect(normaliseDecision(null, "Application Under Consideration").norm).toBe(
      "Under consideration",
    );
    expect(normaliseDecision(null, null).norm).toBe("Awaiting decision");
    expect(normaliseDecision("", "").norm).toBe("Awaiting decision");
  });

  it("renders an unmapped value raw and flags it — never silently dropped", () => {
    const d = normaliseDecision("LN", "Decided");
    expect(d.norm).toBe("LN");
    expect(d.unmapped).toBe(true);
  });
});

describe("planning-london classifiers — record helpers", () => {
  it("suffix is the reference's last segment, upper-cased", () => {
    expect(referenceSuffix("26/00435/PREHH")).toBe("PREHH");
    expect(referenceSuffix("24/00123")).toBe("00123");
    expect(referenceSuffix(null)).toBeNull();
  });

  it("UPRNs normalise to 12 digits, zero-padded; absent stays absent", () => {
    expect(normaliseUprn("000046007808")).toBe("000046007808");
    expect(normaliseUprn("46068169")).toBe("000046068169");
    expect(normaliseUprn(10090848776)).toBe("010090848776");
    expect(normaliseUprn(null)).toBeNull();
    expect(normaliseUprn("")).toBeNull();
  });

  it("dates parse DD/MM/YYYY and reject the impossible", () => {
    expect(parseDatahubDate("29/07/2024")).toBe("2024-07-29");
    expect(parseDatahubDate("31/02/2024")).toBeNull();
    expect(parseDatahubDate("2024-07-29")).toBeNull();
    expect(parseDatahubDate(null)).toBeNull();
  });

  it("the junk centroid is exactly the Cornwall sea point", () => {
    expect(isJunkCentroid(49.766807, -7.55716)).toBe(true);
    expect(isJunkCentroid(51.515224, 0.021177)).toBe(false);
  });

  it("site key is the UPRN, else the normalised address", () => {
    expect(siteKeyFor("010090848776", "Exeter Road", "6", "E16 1GN")).toBe("010090848776");
    expect(siteKeyFor(null, "Exeter Road", "6", "E16 1GN")).toBe("EXETER ROAD | 6 | E16 1GN");
    expect(siteKeyFor(null, "Vincent Street", null, null)).toBe("VINCENT STREET");
  });

  it("the window starts 3 years back, in the query's format", () => {
    expect(windowStartDdMmYyyy(new Date("2026-12-13T00:00:00Z"))).toBe("13/12/2023");
  });

  it("source URLs pass only where they are real http(s) links", () => {
    expect(sourceUrlOrNull("https://example.invalid/x")).toBe("https://example.invalid/x");
    expect(sourceUrlOrNull("Not a link, just a title")).toBeNull();
    expect(sourceUrlOrNull(null)).toBeNull();
  });

  it("the borough-links constant mirrors the migration seed", () => {
    // The migration is the served source; this constant
    // is the loader's fallback and the fixture's. A link
    // fix in one place must land in both — this test
    // reads the migration file and compares borough to
    // URL, so a drift fails here, not on the live site.
    const migration = readFileSync(
      join(here, "..", "db", "migrations", "0057_planning_london.sql"),
      "utf8",
    );
    const seeded = new Map(
      [...migration.matchAll(/\('((?:[^']|'')+)', '((?:[^']|'')+)'\),?/g)].map((m) => [
        m[1].replace(/''/g, "'"),
        m[2],
      ]),
    );
    expect(seeded.size).toBe(33);
    expect(Object.keys(BOROUGH_LINKS).length).toBe(33);
    for (const [borough, url] of Object.entries(BOROUGH_LINKS)) {
      expect(seeded.get(borough), `migration seed missing ${borough}`).toBe(url);
    }
    expect(GLA_AUTHORITIES_URL).toBe(
      "https://www.london.gov.uk/programmes-strategies/londons-planning-authorities",
    );
  });
});
