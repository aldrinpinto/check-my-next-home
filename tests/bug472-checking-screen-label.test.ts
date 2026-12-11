import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import SearchLoading from "../app/search/loading";
import HomeLoading from "../app/search/home/loading";
import DistrictCheckingScreen from "../components/DistrictCheckingScreen";

// BUG-472 (11 Dec 2026, regression run #43): the wider-area
// checking screen's journey spec failed with a strict-mode
// violation — locator('section[aria-label="Checking the
// wider area"]') resolved to 2 elements. Cause, proven in
// the live DOM: while the /search segment streams, the
// loading boundary's frame and the live
// DistrictCheckingScreen share the DOM, and BOTH sections
// carried the same aria-label. The frame is a transient
// placeholder, not a landmark: it must not carry the live
// screen's accessible name. The same mechanism held on the
// home route (the frame and CheckingScreen sharing "Your
// check is under way"), so both frames lose the label.
// These pins hold the split: frames unnamed, live screens
// named. The journey spec is the live pin; this file is
// the fast unit guard, so a re-added label fails the push
// gate instead of next week's regression run.

describe("BUG-472 — the checking frames carry no section aria-label", () => {
  it("the district frame's section is unnamed but keeps its heading", () => {
    const html = renderToStaticMarkup(createElement(SearchLoading));
    expect(html).toContain('<section class="checking dchecking">');
    expect(html).not.toContain('aria-label="Checking the wider area"');
    expect(html).toContain('<h1 class="page-title">Checking the wider area…</h1>');
  });

  it("the home frame's section is unnamed but keeps its heading", () => {
    const html = renderToStaticMarkup(createElement(HomeLoading));
    expect(html).toContain('<section class="checking">');
    expect(html).not.toContain('aria-label="Your check is under way"');
    expect(html).toContain('<h1 class="page-title">Your check is under way</h1>');
  });

  it("the live district screen keeps the name", () => {
    const html = renderToStaticMarkup(
      // eslint-disable-next-line react/no-children-prop -- createElement's props must carry children for typecheck (React 19 types require it in the props object); the rule's separate-arguments form fails tsc here.
      createElement(DistrictCheckingScreen, {
        outward: "E16",
        children: createElement("p", null, "results"),
      }),
    );
    expect(html).toContain(
      '<section class="checking dchecking" aria-label="Checking the wider area">',
    );
    expect(html).toContain('<h1 class="page-title">Checking the wider area…</h1>');
  });
});
