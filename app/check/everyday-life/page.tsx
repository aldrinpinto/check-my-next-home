import type { Metadata } from "next";

import { CheckPageView } from "../../../components/ContentPage";
import { CHECK_PAGES } from "../../../lib/check-pages";
import { PAGE_SEO, pageMetadata } from "../../../lib/seo";

// The /check/everyday-life landing page: one of the SEO landing
// pages, rendered by the shared content-page template from
// its locked copy constant (lib/check-pages.ts) and its
// locked title/description pair (lib/seo.ts, consumed here
// — never re-written per page). Built 9 Dec 2026 at the
// founder's direction so the "Food, leisure & everyday
// life" tile owns a page of its own, rather than staying
// unlinked or pointing at family-essentials, which is not
// its page.
export const metadata: Metadata = pageMetadata({
  ...PAGE_SEO["/check/everyday-life"],
  path: "/check/everyday-life",
});

export default function EverydayLifeCheckPage() {
  return <CheckPageView page={CHECK_PAGES["/check/everyday-life"]} />;
}
