import type { Metadata } from "next";

import { CheckPageView } from "../../../components/ContentPage";
import { CHECK_PAGES } from "../../../lib/check-pages";
import { PAGE_SEO, pageMetadata } from "../../../lib/seo";

// The /check/neighbours landing page: one of the SEO landing
// pages, rendered by the shared content-page template from
// its locked copy constant (lib/check-pages.ts) and its
// locked title/description pair (lib/seo.ts, consumed here
// — never re-written per page). Built 9 Dec 2026 at the
// founder's direction so the "Your neighbours & the area"
// tile owns a page of its own, rather than staying unlinked:
// the Census tables it explains had no check page, and the
// results page's census section linked at the How-we-check
// hub instead (NB-09 — retired 9 Dec 2026: the census
// section and the district list now link here).
export const metadata: Metadata = pageMetadata({
  ...PAGE_SEO["/check/neighbours"],
  path: "/check/neighbours",
});

export default function NeighboursCheckPage() {
  return <CheckPageView page={CHECK_PAGES["/check/neighbours"]} />;
}
