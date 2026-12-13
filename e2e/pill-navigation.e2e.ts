import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";

// Clickable summary pills (founder direction, 9 Dec 2026;
// D68 Regression): a pill on the results page's short
// version jumps to its factor's own section inside its
// tab — the tab switches client-side, the section scrolls
// into view and flashes once, and the tap posts a
// pill_clicked journey event (factor, tab, section).
//
// Birkdale (CM3 2JT, 19 Birkdale Rise) is the golden home:
// its strip carries Flood, Air quality, Primary and
// Secondary among its pills, spanning three of the four
// tabs. The mapping for all twelve D75 factors is pinned
// in tests/results.test.ts; this spec proves the live
// behaviour — switch, scroll, flash, count — on the
// served page, at desktop and phone widths (the strip is
// one horizontally scrollable row on a phone, BUG-369,
// and the tap must not fight the scroll).

async function reachBirkdaleResults(page: Page) {
  await page.goto("/");
  await page.locator("#postcode").fill("CM3 2JT");
  await page.getByRole("button", { name: "Check this home" }).click();
  await page.waitForURL("**/search/home?postcode=CM3+2JT");
  await page.locator(".picker__trigger").click();
  await page.locator(".picker__panel").getByRole("option", { name: "19 Birkdale Rise" }).click();
  await page.waitForURL(/\/search\/home\?postcode=.*&home=/);
  await expect(page.locator(".results")).toBeVisible({ timeout: 30_000 });
}

test.describe("clickable summary pills — regression", () => {
  test(
    "a pill switches to its factor's tab, scrolls to the section and flashes it, and posts pill_clicked",
    { tag: "@regression" },
    async ({ page }) => {
      test.setTimeout(180_000);
      const posts: { event: string; details?: Record<string, unknown> }[] = [];
      // Beacon bodies are readable via postData() only while
      // request interception is active on the page (see
      // e2e/journey-events.e2e.ts).
      await page.route("**/api/events", (route) => route.continue());
      page.on("request", (request) => {
        if (request.method() === "POST" && request.url().includes("/api/events")) {
          try {
            posts.push(JSON.parse(request.postData() ?? "{}"));
          } catch {
            // An unparseable post is the server's 400 case,
            // not this spec's concern.
          }
        }
      });

      await reachBirkdaleResults(page);

      // The strip's pills are buttons, not spans.
      const stripButtons = page.locator(".results-strip button.pill--summary--clickable");
      await expect(stripButtons.first()).toBeVisible();
      expect(await stripButtons.count()).toBeGreaterThan(0);

      // Flood lives on Home, Costs & Risks — a different
      // tab from the default Family Checks.
      await page.getByRole("button", { name: "See the Flood section" }).click();
      await expect(page.getByRole("tab", { name: "Home, Costs & Risks" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.locator("#section-flood .results-section__heading")).toBeVisible();
      await expect(page.locator('[data-section="flood"]')).toHaveClass(/results-section--flash/, {
        timeout: 5_000,
      });

      // Air quality lives on The Neighbourhood — and its
      // section is "air-noise" (PILL_TARGETS): the
      // Air quality & noise section carries both factors.
      // Crime is not in Birkdale's strip (BUG-447: the
      // test used to wait here for a Crime pill that
      // can never appear).
      await page.getByRole("button", { name: "See the Air quality section" }).click();
      await expect(page.getByRole("tab", { name: "The Neighbourhood" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.locator("#section-air-noise .results-section__heading")).toBeVisible();

      // Primary and Secondary live on Family Checks —
      // back to the first tab. The split (founder ruling,
      // 13 Dec 2026) gives each its own pill and its own
      // section: Primary lands on Primary schools,
      // Secondary on Secondary schools.
      await page.getByRole("button", { name: "See the Primary section" }).click();
      await expect(page.getByRole("tab", { name: "Family Checks" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(
        page.locator("#section-schools-primary .results-section__heading"),
      ).toBeVisible();
      await page.getByRole("button", { name: "See the Secondary section" }).click();
      await expect(
        page.locator("#section-schools-secondary .results-section__heading"),
      ).toBeVisible();

      // The taps were counted: one pill_clicked per tap,
      // carrying the factor, tab and section — and nothing
      // finer (no address, no postcode, no home).
      await expect
        .poll(
          () =>
            posts.filter(
              (post) =>
                post.event === "pill_clicked" &&
                (post.details as { pill?: string } | undefined)?.pill === "Flood",
            ).length,
          { timeout: 30_000, intervals: [250] },
        )
        .toBe(1);
      const floodPost = posts.find(
        (post) =>
          post.event === "pill_clicked" &&
          (post.details as { pill?: string } | undefined)?.pill === "Flood",
      );
      expect(floodPost?.details).toEqual({ pill: "Flood", tab: "home", section: "flood" });
      const airQualityPost = posts.find(
        (post) =>
          post.event === "pill_clicked" &&
          (post.details as { pill?: string } | undefined)?.pill === "Air quality",
      );
      expect(airQualityPost?.details).toEqual({
        pill: "Air quality",
        tab: "neighbourhood",
        section: "air-noise",
      });
      const primaryPost = posts.find(
        (post) =>
          post.event === "pill_clicked" &&
          (post.details as { pill?: string } | undefined)?.pill === "Primary",
      );
      expect(primaryPost?.details).toEqual({
        pill: "Primary",
        tab: "family",
        section: "schools-primary",
      });
      const secondaryPost = posts.find(
        (post) =>
          post.event === "pill_clicked" &&
          (post.details as { pill?: string } | undefined)?.pill === "Secondary",
      );
      expect(secondaryPost?.details).toEqual({
        pill: "Secondary",
        tab: "family",
        section: "schools-secondary",
      });
      expect(posts.filter((post) => post.event === "pill_clicked").length).toBe(4);
    },
  );

  test(
    "at phone width a pill tap still switches the tab (the scrollable strip does not swallow it)",
    { tag: "@regression" },
    async ({ page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width: 390, height: 844 });
      await reachBirkdaleResults(page);

      await page.getByRole("button", { name: "See the Flood section" }).click();
      await expect(page.getByRole("tab", { name: "Home, Costs & Risks" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.locator("#section-flood .results-section__heading")).toBeVisible();
    },
  );
});
