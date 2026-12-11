// BUG-479 — the /sample-report route's interim: while a
// navigation into the route resolves, the visitor sees
// the sample report's own skeleton at once (components/
// SampleReportSkeleton.tsx) — the SAMPLE banner, the
// masthead and the first sections in outline — instead
// of the old page sitting unchanged for ~1.7 s with no
// feedback at all. The boundary also unlocks Link
// prefetch of the shell: with no loading boundary a
// dynamic page cannot prefetch, so every entry point
// paid the full resolve before anything moved.
//
// Rendered statically on the server inside the page's
// own .site-pages column, exactly as the page renders
// it — the layout's header and footer stand around it
// either way. See the skeleton's own note for why its
// shapes carry .sample-loading__* classes and never the
// report's own: no locator the live page owns may match
// the placeholder.
import SampleReportSkeleton from "../../components/SampleReportSkeleton";

export default function SampleReportLoading() {
  return (
    <main className="site-pages">
      <div className="site-pages__inner">
        <SampleReportSkeleton />
      </div>
    </main>
  );
}
