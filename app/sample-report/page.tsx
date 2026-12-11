import type { Metadata } from "next";
import { Suspense } from "react";

import PostcodeBox from "../../components/PostcodeBox";
import SampleReportBody from "../../components/SampleReportBody";
import SampleReportSkeleton from "../../components/SampleReportSkeleton";
import { getSampleReportView } from "../../lib/server/sample-report";
import { getSampleReportBody } from "../../lib/server/sample-report-html";
import { PAGE_SEO, pageMetadata, SAMPLE_REPORT_INDEXABLE } from "../../lib/seo";

// M7.8 — the Sample report (Final Sample Master view 7):
// the detailed report's web preview the header and footer
// already link.
//
// BUG-159 — the sample stops being hand-built: the
// document is the REAL generated report, assembled per
// section from the golden homes' served bundles and
// anonymised (lib/server/sample-report.ts), rendered by
// the report's own page component. What a visitor reads
// here is the product's own output wearing the fiction
// home's identity.
//
// M8.8 — the sample as an SEO asset: the locked pair now
// carries the example intent (lib/seo.ts), and the page's
// indexability reads the step's one gate
// (SAMPLE_REPORT_INDEXABLE): while the gate is shut the
// robots lock is passed explicitly, so the page stays
// noindexed in EVERY environment — the production name
// included, where the environment rule alone would
// otherwise open it. The flip at go-live is that one
// constant. Under the document stands its PDF download
// line: the same document as one file
// (SAMPLE_REPORT_PDF_PATH), printed from the sample's
// own print view (app/sample-report/print) with the
// SAMPLE marking on its cover.
export const metadata: Metadata = pageMetadata({
  ...PAGE_SEO["/sample-report"],
  path: "/sample-report",
  noindex: !SAMPLE_REPORT_INDEXABLE,
});

// The sample is generated from the filed data at request
// time (cached per process by its seam), like the bought
// report's own view.
//
// BUG-219: the page stays force-dynamic — removing it
// would make Next statically generate the page at build
// time, and the build has no database (the view seam
// would live-generate and the build would fail). What
// changes is the body: when the bake has written the
// pre-rendered body (lib/server/sample-report-html.ts),
// the page serves it verbatim inside the same shell
// instead of re-rendering the whole document per hit.
// The layout, header, footer and head still render per
// hit, exactly as today — so the served body is
// identical either way, and the visual guard photographs
// the same page. BUG-364: the check-another-home box is
// the one exception — it is rendered live by the page,
// after the body, in both branches, because a box baked
// into static HTML never hydrates and searches nothing.
//
// BUG-479: the body streams behind a Suspense boundary
// now — the page itself awaits nothing, so the shell
// (layout, header, title, the box below) renders and
// reaches the visitor in ~10 ms, and the body streams
// after it under the skeleton (app/sample-report/
// loading.tsx covers the navigation itself, this
// boundary covers the body's own resolve). The body
// stays server-rendered HTML in the document itself —
// it is NOT fetched client-side — so curl and
// view-source still show the full content (M12.11: the
// AI crawlers do not run JavaScript, so anything
// missing from the served HTML does not exist for
// them). That rules out the static-asset fetch for this
// page: the fetch would have stopped the body shipping
// twice, but at the cost of the served HTML carrying no
// report at all. The double-ship itself is inherent to
// inlining a string through App Router — the string
// rides the flight payload as well as the markup — and
// is shrunk, not removed, by BUG-479's geometry
// simplification (lib/report.ts): the baked body falls
// from ~6 MB to well under 1 MB, so the served
// document falls from ~12 MB to ~2x the shrunk body
// and the per-hit gzip work falls with it. The
// repeat-visit cache (next.config.ts's BUG-219 header)
// already stands and is unchanged.
export const dynamic = "force-dynamic";

// BUG-364: the check-another-home box, rendered live by
// the page in both branches — ReportPage's exact markup
// (components/ReportPage.tsx), so the box reads and
// behaves exactly as the bought report's own. It cannot
// live in the baked body: static HTML injected verbatim
// never hydrates, and a baked PostcodeBox searches
// nothing. The box stands after the body fragment —
// below the document and the PDF download line — inside
// the same .site-pages__inner column, in both branches.
function CheckAnotherHomeBox() {
  return (
    <section className="report-door__card report-check-again" aria-label="Check another home">
      <h2>Done with this home? Check another one</h2>
      <PostcodeBox bare />
    </section>
  );
}

// BUG-479: the body's own resolve, behind the Suspense
// boundary below — the baked body when one stands, the
// live render otherwise. Kept as a separate server
// component so the page itself stays synchronous and
// the shell streams first.
async function SampleReportBodySlot() {
  const body = await getSampleReportBody();
  if (body !== null) {
    return <div dangerouslySetInnerHTML={{ __html: body }} />;
  }
  const view = await getSampleReportView();
  return <SampleReportBody view={view} forPdf />;
}

export default function SampleReportPage() {
  return (
    <main className="site-pages">
      <div className="site-pages__inner">
        <Suspense fallback={<SampleReportSkeleton />}>
          <SampleReportBodySlot />
        </Suspense>
        <CheckAnotherHomeBox />
      </div>
    </main>
  );
}
