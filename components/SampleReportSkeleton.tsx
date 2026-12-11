// BUG-479 — the sample report's loading skeleton: what
// the visitor sees the instant a sample-report link is
// clicked, while the report itself resolves. The click
// must feel acknowledged at once — before this boundary
// the old page sat unchanged for ~1.7 s on a cold load
// with no feedback at all.
//
// The dress is the sample's own (Final Sample Master
// view 7): the real SAMPLE banner on top, then the
// report document's own shapes — the masthead with its
// forest rule and five-cell meta grid, the short
// version's tile grid, and the first numbered sections
// with a chart-card block — filled with muted bars
// instead of figures. No invented look.
//
// Deliberately NOT the report's own classes: the
// skeleton must never match a locator the live page
// owns — the visual guard waits on .rpt-section, the
// phone proof on .rpt-doc, the SEO proof on the
// watermark's eight marks — so every shape here carries
// its own .sample-loading__* class and the document
// never renders a heading, a watermark or a section
// landmark while it loads. No data-row hooks either
// (BUG-472's rule: while the fallback and the live
// page share the DOM, a hook on both breaks the
// strict-mode locators). The banner copy below is the
// SAMPLE_BANNER_LINE verbatim (components/
// SampleReportDocument.tsx) — the banner is static
// copy, so it can stand here word for word, and the
// BUG-479 tests pin the two to the same sentence.
//
// The bars pulse gently; the D44 reduced-motion rule
// already stills every animation for visitors who ask
// for it, so no separate stilling is needed here.
function Bar({ width, height }: { width: string; height: number }) {
  return (
    <div
      className="sample-loading__bar"
      aria-hidden="true"
      style={{ width, height: `${height}px` }}
    />
  );
}

function SecHead({ num, width }: { num: string; width: string }) {
  return (
    <div className="sample-loading__secHead">
      <span className="sample-loading__secNum" aria-hidden="true">
        {num}
      </span>
      <Bar width={width} height={24} />
    </div>
  );
}

export default function SampleReportSkeleton() {
  return (
    <div className="sample-loading" role="status">
      <div className="sample-banner">
        <span className="sample-pill">SAMPLE</span>
        <p>
          This is a sample report, so you can see exactly what a detailed report looks like before
          you ever pay for one. The home in this sample is an invented example — its facts are drawn
          from real checks of real homes, combined section by section and anonymised — and the
          document below follows the format every detailed report follows.
        </p>
      </div>
      <div className="sample-loading__doc">
        <div className="sample-loading__mast">
          <p className="sample-loading__brand">Check My Next Home · Detailed Report</p>
          <Bar width="min(420px, 80%)" height={32} />
          <div style={{ height: 8 }} aria-hidden="true" />
          <Bar width="min(300px, 60%)" height={18} />
          <div className="sample-loading__meta">
            {[0, 1, 2, 3, 4].map((cell) => (
              <div key={cell} className="sample-loading__meta-cell">
                <Bar width="55%" height={11} />
                <Bar width="85%" height={17} />
              </div>
            ))}
          </div>
          <p className="sample-loading__note">Loading the sample report…</p>
        </div>
        <div className="sample-loading__section">
          <SecHead num="✓" width="min(220px, 55%)" />
          <Bar width="92%" height={15} />
          <div style={{ height: 10 }} aria-hidden="true" />
          <Bar width="78%" height={15} />
          <div className="sample-loading__tiles">
            {[0, 1, 2, 3].map((tile) => (
              <div key={tile} className="sample-loading__tile">
                <Bar width="60%" height={11} />
                <Bar width="80%" height={20} />
                <Bar width="90%" height={11} />
              </div>
            ))}
          </div>
          <Bar width="88%" height={15} />
          <div style={{ height: 10 }} aria-hidden="true" />
          <Bar width="64%" height={15} />
        </div>
        <div className="sample-loading__section">
          <SecHead num="1" width="min(260px, 60%)" />
          <div className="sample-loading__tiles">
            {[0, 1, 2, 3].map((tile) => (
              <div key={tile} className="sample-loading__tile">
                <Bar width="60%" height={11} />
                <Bar width="80%" height={20} />
                <Bar width="90%" height={11} />
              </div>
            ))}
          </div>
          <Bar width="95%" height={15} />
          <div style={{ height: 10 }} aria-hidden="true" />
          <Bar width="71%" height={15} />
        </div>
        <div className="sample-loading__section">
          <SecHead num="2" width="min(280px, 65%)" />
          <Bar width="90%" height={15} />
          <div style={{ height: 10 }} aria-hidden="true" />
          <Bar width="76%" height={15} />
          <div className="sample-loading__chart">
            <Bar width="45%" height={13} />
            <div style={{ height: 12 }} aria-hidden="true" />
            <Bar width="100%" height={180} />
          </div>
        </div>
        <div className="sample-loading__section">
          <SecHead num="3" width="min(240px, 58%)" />
          <Bar width="93%" height={15} />
          <div style={{ height: 10 }} aria-hidden="true" />
          <Bar width="69%" height={15} />
        </div>
      </div>
    </div>
  );
}
