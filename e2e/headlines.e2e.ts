import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";

// M7.9 E2E (D68) — the free headlines on the Home, Costs &
// Risks tab, against the SERVED app + the seeded golden
// corpus, on all three universal golden homes. Regression
// only: this step authors no Smoke, and no Regression spec
// is promoted to Smoke (D68 clause 7).
//
// The step's E2E paragraph, as adopted: the planning
// hand-off renders as served (council named, register
// named, the GOV.UK register search link) on the two
// non-London homes; on Exeter, a London home, the filed
// answer renders instead (D14, Phase 1, BUG-501) — the
// proposal count, the own-history sentence and the
// borough register search link. The brownfield headline
// in its served short form and the built-up-area line
// render as served, and the negatives hold page-wide —
// no planning-application count outside London, no named
// planning list, no company name, and no standalone
// monthly cost-of-ownership headline. The composed Costs lead
// (the two D33 monthly figures in one line, each half
// restated inside its own section) is the settled form
// and is NOT a violation: the spec asserts the lead's
// composed shape and that it is the Costs section's only
// monthly total, rather than asserting its absence. With
// COMPANY_OWNERSHIP_ENABLED off (the shipped state) no
// company-ownership headline renders at all; the flag-on
// form is pinned at view level in tests/results.test.ts,
// because the harness serves the shipped flag position.
//
// The negatives are asserted on the sections that could
// carry them, with their tab open — the suite's
// established pattern (e2e/results.e2e.ts). That scoping
// is complete, not approximate: the view builder renders
// the planning hand-off, the company line and any monthly
// total nowhere else on the page (lib/results.ts), so a
// headline cannot hide in another tab.
//
// The "no named planning list" negative is carried by
// the facts asserted together: on the hand-off homes,
// the hand-off line itself (which states no
// applications are listed), exactly one link in the
// section (the register search), and no application
// count anywhere in the section's text; on Exeter, the
// filed headline plus the single borough link — the
// free page names no application.
//
// T-WEB map (M7.15 citation tidy):
//   No T-WEB row — the three parameterised specs
//   discharge M7.9's adopted E2E paragraph (the planning
//   hand-off on the non-London homes, the filed answer
//   on Exeter, brownfield and built-up headlines on the
//   golden homes).

const GOV_UK_REGISTER_SEARCH = "https://www.gov.uk/search-register-planning-decisions";

// The filed answer's link (BUG-501): the borough register
// search page, not the GOV.UK search — Newham has no
// constructible per-record deep link from a reference
// alone, so the borough search page is the link.
const NEWHAM_REGISTER_SEARCH =
  "https://pa.newham.gov.uk/online-applications/search.do?action=simple&searchType=Application";

const COMPOSED_LEAD =
  /About £[\d,.]+ a month: council tax £[\d,.]+ a month \(Band D average, £[\d,.]+ a year\) \+ EPC estimated energy about £[\d,.]+ a month \(£[\d,.]+ a year\)\. Mortgage not included\./;

async function searchFromHome(page: Page, text: string) {
  await page.goto("/");
  await page.locator("#postcode").fill(text);
  await page.getByRole("button", { name: "Check this home" }).click();
}

async function reachResults(page: Page, postcode: string, rowName: string) {
  // Picker removed (18 Nov 2026): the submit lands on the
  // whole-postcode check; its home dropdown carries the
  // postcode's homes (founder ruling, 20 Nov 2026 — the
  // list dump is gone), and choosing one goes straight
  // to that home's check.
  await page.waitForURL(`**/search/home?postcode=${postcode.replace(" ", "+")}`);
  await page.locator(".picker__trigger").click();
  await page.locator(".picker__panel").getByRole("option", { name: rowName }).click();
  await page.waitForURL(/\/search\/home\?postcode=.*&home=/);
  await expect(page.locator(".results")).toBeVisible({ timeout: 30_000 });
}

async function openTab(page: Page, name: string) {
  await page.getByRole("tab", { name }).click();
}

interface GoldenHome {
  label: string;
  postcode: string;
  rowName: string;
  council: string;
  // The brownfield headline counts the five-mile search
  // (BUG-126 widened it from two miles); on the seeded
  // fixture corpus the counts are the cut's three-mile
  // counts, the cut holding no rows beyond three miles
  // of a golden home.
  brownfieldLine: string;
  builtUpLine: string;
  // Exeter is a London home: the seeded fixture files the
  // London planning answer for it (D14, Phase 1, BUG-501),
  // so its planning assertions are the filed form, not the
  // hand-off. The counts are the FIXTURE's own (44
  // proposals, 7 refused) — never the live load's 46/8.
  filedPlanning?: boolean;
}

const GOLDEN_HOMES: GoldenHome[] = [
  {
    label: "Birkdale CM3 2JT",
    postcode: "CM3 2JT",
    rowName: "19 Birkdale Rise",
    council: "Braintree",
    brownfieldLine: "10 recorded brownfield sites within 5 miles of the postcode point",
    builtUpLine: "Inside the Hatfield Peverel built-up area",
  },
  {
    label: "Exeter E16 1GN",
    postcode: "E16 1GN",
    rowName: "6 Exeter Road",
    council: "Newham",
    brownfieldLine: "226 recorded brownfield sites within 5 miles of the postcode point",
    builtUpLine: "Inside the Newham built-up area",
    filedPlanning: true,
  },
  {
    label: "Minerva KT17 1FH",
    postcode: "KT17 1FH",
    rowName: "Flat 4, Minerva House, 12 Ceres Crescent",
    council: "Epsom and Ewell",
    brownfieldLine: "98 recorded brownfield sites within 5 miles of the postcode point",
    builtUpLine: "Inside the Ewell built-up area",
  },
];

test.describe("M7.9 headlines — regression", () => {
  for (const home of GOLDEN_HOMES) {
    test(
      home.filedPlanning
        ? `${home.label}: the filed planning answer, brownfield and built-up headlines render as served; the negatives hold`
        : `${home.label}: the planning hand-off, brownfield and built-up headlines render as served; the negatives hold`,
      { tag: "@regression" },
      async ({ page }) => {
        await searchFromHome(page, home.postcode);
        await reachResults(page, home.postcode, home.rowName);
        await openTab(page, "Home, Costs & Risks");

        const planning = page.locator('[data-section="planning-protection"]');

        if (home.filedPlanning) {
          // The filed London answer (D14, Phase 1, BUG-501),
          // as served from the seeded fixture: the proposal
          // count, the home's own-history sentence, and the
          // borough register search link. The counts are
          // the FIXTURE's own — 44 proposals, 7 refused —
          // never the live load's 46/8; do not re-pull the
          // fixture to match live.
          await expect(planning).toContainText("Planning applications nearby");
          await expect(planning).toContainText(
            "44 proposals within 0.31 miles of this home in the last 3 years.",
          );
          await expect(planning).toContainText(
            "No applications for this home itself in the last 3 years.",
          );
          const registerLink = planning.getByRole("link", {
            name: "Check planning applications near this home",
          });
          await expect(registerLink).toHaveAttribute("href", NEWHAM_REGISTER_SEARCH);
          // The borough register search is the section's
          // only link — the free page names no application.
          await expect(planning.locator("a")).toHaveCount(1);
        } else {
          // The D31 hand-off, as served: the council named,
          // its planning register named, the GOV.UK register
          // search link — never a count, never a named list.
          await expect(planning).toContainText(
            `Planning applications for this area are published on the planning register kept by ${home.council} — we do not hold a copy, so no applications are listed here; the link below takes you to the official search, where you enter the postcode`,
          );
          // HCR-09 (BUG-153): this page's link label is the
          // sample's — "Check planning applications near
          // this home". The bundle label ("Search the
          // register of planning decisions (GOV.UK)") is
          // the report's; the free page overrides it here.
          // Expect the served label, not the bundle's
          // (BUG-438: the bundle name never matches this
          // page — it was masked while :134 failed).
          const registerLink = planning.getByRole("link", {
            name: "Check planning applications near this home",
          });
          await expect(registerLink).toHaveAttribute("href", GOV_UK_REGISTER_SEARCH);
          // The register search is the section's only link —
          // a named list of applications would render here.
          await expect(planning.locator("a")).toHaveCount(1);
          // No planning-application count anywhere in the
          // section's text.
          await expect(planning).not.toContainText(/\d+\s+(?:planning\s+)?applications/i);
        }

        // The brownfield headline in its served short form
        // and the built-up-area line, as served.
        await expect(planning).toContainText(home.brownfieldLine);
        await expect(planning).toContainText(home.builtUpLine);

        // No company-ownership headline at all while the
        // flag is off (the shipped state) — and so no
        // company name either.
        await expect(planning).not.toContainText("Owned by a company");
        await expect(planning).not.toContainText("Company ownership");

        // The Costs lead is the settled composed form: the
        // two D33 figures in one line, each half restated
        // in its own section below — present, shaped as
        // composed, and the section's only monthly total.
        // The enumeration covers both line forms the
        // section renders: plain lines (.results-line) and
        // the Master's tagged rows, whose text rides in
        // .results-row__text — the lead itself has been a
        // tagged row (the £ / MONTH badge row, exactly as
        // the sample carries it) since the parity fix
        // batch conformed the Costs rows to the sample's
        // .row form; before the batch it was a plain line
        // and this filter saw it (CI #221 diagnosis).
        const costs = page.locator('[data-section="costs"]');
        await expect(costs).toContainText(COMPOSED_LEAD);
        const costLines = await costs
          .locator(".results-line, .results-row__text")
          .allTextContents();
        const totals = costLines.filter((line) => /^About £[\d,.]+ a month:/.test(line.trim()));
        expect(totals).toHaveLength(1);
        expect(totals[0]).toMatch(COMPOSED_LEAD);

        // No standalone monthly cost-of-ownership headline:
        // the phrase exists in neither of the sections
        // that could carry a cost headline.
        await expect(costs).not.toContainText(/cost of ownership/i);
        await expect(planning).not.toContainText(/cost of ownership/i);
      },
    );
  }
});
