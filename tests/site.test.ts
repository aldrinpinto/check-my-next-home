import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as site from "../lib/site";
import {
  COMPANY_OWNERSHIP_ENABLED,
  DISCLAIMER_SHORT_FORM,
  HOME_HERO_HEADLINE,
  SITE_DESCRIPTION,
  SITE_MANIFESTO,
  SITE_NAME,
  SITE_TAGLINE,
  TEST_LABEL_TEXT,
  showTestLabel,
} from "../lib/site";

describe("site identity", () => {
  it("uses the decided name", () => {
    expect(SITE_NAME).toBe("Check My Next Home");
  });

  // D38 (M6.10) — this pin change IS the decision record. The
  // previous pin held SITE_STRAPLINE to the M3 family headline
  // as "the agreed family strapline"; D12 (13 Nov 2026) had
  // already superseded it with the tagline below, but neither
  // the code nor this test was ever updated, so the drift was
  // locked in by the test. The reconciliation: the tagline is
  // the site's line, the manifesto is the hero kicker, and the
  // family headline survives only as homepage hero copy.
  it("uses the decided tagline (D12)", () => {
    expect(SITE_TAGLINE).toBe("Check the house. Choose the home.");
  });

  it("uses the decided manifesto, as hero kicker only (D12)", () => {
    expect(SITE_MANIFESTO).toBe("For the family who'll live there — not just the buyer.");
  });

  // D44 (16 Nov 2026), corrected at M7.2 — this pin change IS
  // the decision record, as the D38 change above was. D38 kept
  // the M3 family headline as homepage hero copy; D44 retired
  // it from the hero entirely and made the Final Design's
  // family-pass headline the H1. The M3 line now survives
  // nowhere in the product (tests/home-page.test.ts guards the
  // page and the constants against its return).
  it("carries the D44 hero headline — the M3 line is retired (M7.2)", () => {
    expect(HOME_HERO_HEADLINE).toBe(
      "You're not buying a house. You're choosing your family's home.",
    );
  });

  it("no longer carries a site-wide strapline constant", () => {
    expect("SITE_STRAPLINE" in site).toBe(false);
  });

  it("uses the locked homepage meta description (D38)", () => {
    expect(SITE_DESCRIPTION).toBe(
      "The checks to run before buying a home — schools, flooding, crime counts, sold prices, broadband and more, from one postcode. Official data as published, with its source and date.",
    );
  });
});

describe("D9 short form (M6.10, D38)", () => {
  it("is pinned verbatim — M7 renders this string beside the results", () => {
    expect(DISCLAIMER_SHORT_FORM).toBe(
      "We present official data as it is published, with its source and date. We do not score, rate or recommend homes or areas.",
    );
  });
});

describe("TEST label (M2.8, form changed 17 Nov 2026)", () => {
  // Founder ruling, 17 Nov 2026 — this pin change IS the
  // decision record, as the D38/D44 changes above were. The
  // M2.8 amber strip ("TEST SITE — not the real service") is
  // retired: it sat across the top of every page and spoiled
  // the founder's look-and-feel evaluation of the play server.
  // The marker is now a small black label in the page's
  // top-right corner; the gate itself is unchanged.
  it("uses the agreed label wording", () => {
    expect(TEST_LABEL_TEXT).toBe("Test site");
  });

  it("shows on the play environment", () => {
    expect(showTestLabel("play")).toBe(true);
  });

  it("shows when the environment name is unset", () => {
    expect(showTestLabel(undefined)).toBe(true);
  });

  it("never shows on the real site (production)", () => {
    expect(showTestLabel("production")).toBe(false);
  });
});

describe("company ownership flag (M5.13 / D18, kill switch 10 Dec 2026)", () => {
  // Re-import lib/site with a stubbed environment: the flag is
  // resolved once at module load, so the stubs must be in place
  // before the import, and the registry must be reset first
  // (the same shape as the report-price tests).
  async function loadSiteWith(companyOwnership?: string) {
    vi.resetModules();
    vi.unstubAllEnvs();
    if (companyOwnership !== undefined) vi.stubEnv("COMPANY_OWNERSHIP_ENABLED", companyOwnership);
    return import("../lib/site");
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("defaults to OFF when unset — the filed data must not surface anywhere user-facing", () => {
    // This pin change IS the decision record (founder, 10 Dec
    // 2026): the flag is now an env setting, not a checked-in
    // constant, and D18's AND condition (written clause-3.2
    // answer + go) is superseded — the feature goes ahead
    // without HM Land Registry's answer, with this flag as
    // the kill switch if they reject it in future. The
    // default stays off: a server with no env line serves
    // nothing company-owned, and the flag turns on only on
    // the founder's word, after the national load files.
    expect(COMPANY_OWNERSHIP_ENABLED).toBe(false);
  });

  it('honours the env value — "true" turns it on', async () => {
    const site = await loadSiteWith("true");
    expect(site.COMPANY_OWNERSHIP_ENABLED).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('honours the env value — "false" keeps it off', async () => {
    const site = await loadSiteWith("false");
    expect(site.COMPANY_OWNERSHIP_ENABLED).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("treats a blank value as unset — off, no warning", async () => {
    const site = await loadSiteWith("");
    expect(site.COMPANY_OWNERSHIP_ENABLED).toBe(false);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("falls back to off with a warning for an unrecognised value", async () => {
    const site = await loadSiteWith("yes");
    expect(site.COMPANY_OWNERSHIP_ENABLED).toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });
});
