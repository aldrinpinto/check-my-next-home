// The site's identity, in one place. Pages and tests both read from here,
// so the name and tagline can never drift apart.

export const SITE_NAME = "Check My Next Home";

// The decided tagline (D12, 13 Nov 2026; reconciled into the code
// at M6.10 under D38). The homepage title leads with it (lib/seo.ts,
// PAGE_SEO). Until M6.10 the code still carried the superseded M3
// family headline as a site-wide strapline while D12's tagline
// existed nowhere in the product — that drift is what this
// reconciliation closes.
export const SITE_TAGLINE = "Check the house. Choose the home.";

// The manifesto (D12): the hero kicker ONLY — never in the header,
// never in a title or a meta description.
export const SITE_MANIFESTO = "For the family who'll live there — not just the buyer.";

// The manifesto's kicker form (parity fix batch, 18 Nov 2026):
// the Final Sample Master's hero kicker carries NO full stop —
// the stop exists only in the manifesto block's line and in the
// results page's intro line, which keep SITE_MANIFESTO above.
// The landing hero's kicker renders this form.
export const SITE_KICKER = "For the family who'll live there — not just the buyer";

// The homepage hero headline (D44, founder ruling 16 Nov 2026;
// corrected at M7.2). The M3 family headline this constant used
// to carry was kept as hero copy by D38; D44 retired it from
// the hero entirely, and this correction is the retirement
// landing in the code — the M3 line survives nowhere in the
// product now. This line is homepage hero copy only: it is not
// a site-wide strapline, and nothing else may consume it.
export const HOME_HERO_HEADLINE = "You're not buying a house. You're choosing your family's home.";

// The homepage's meta description (M6.10, D38): descriptive voice
// with the as-published frame — what is checked and from what,
// never a mover-addressed question, never an outcome promise, and
// no figures (D38's snippet-risk lock: no figure in any title or
// meta, ever). PAGE_SEO in lib/seo.ts carries it as the homepage
// entry; this constant is its single source.
export const SITE_DESCRIPTION =
  "The checks to run before buying a home — schools, flooding, crime counts, sold prices, broadband and more, from one postcode. Official data as published, with its source and date.";

// The D9 short form — the disclaimer wording that sits beside the
// website results (D9: the full standing wording lives in the
// Terms and About the data pages and in every report's closing
// block; those surfaces are M8/M10 work). Written at M6.10 under
// D38 from D9's own opening words, verbatim, and pinned by exact
// test: M7 renders this string beside the results, it does not
// invent one. It never appears in a title or a meta — it is a
// beside-results frame, not a search promise.
export const DISCLAIMER_SHORT_FORM =
  "We present official data as it is published, with its source and date. We do not score, rate or recommend homes or areas.";

// The results page's closing disclaimer block (plan step
// M7.4, fold-in: pinned verbatim as a site constant beside
// the D9 short form). Transcribed exactly from the Final
// Design's website form of the block (the Stop W4
// walkthrough's results page — the primary website journey;
// a compressed variant exists in the design's step-3 detail
// mock and is NOT this surface's form). It renders at the
// very bottom of the free results page, below the tabs. The
// block's final sentence names the How we check page: the
// constant carries the sentence's text up to the link, and
// the page renders the link itself from
// DISCLAIMER_CLOSING_LINK_LABEL + HOW_WE_CHECK_PATH, so the
// pinned words and the link can never drift apart.
export const DISCLAIMER_CLOSING_BLOCK =
  "School places are never promised and catchments are not guaranteed — check council and school admissions, apply by 31 Oct (secondary) / 15 Jan (primary). GP lists and NHS dentist places open and close. Pet data from OpenStreetMap may be incomplete. Air quality, noise and solar are modelled. This result is information, not advice. Full method, sources and disclaimers:";
export const DISCLAIMER_CLOSING_LINK_LABEL = "How we check";
export const HOW_WE_CHECK_PATH = "/how-we-check";

// The one canonical host (plan, SEO appendix card D): canonical tags,
// the sitemap and the structured data all point here. The .com domain
// and www 301-redirect to it (redirect set up in M1.3).
export const SITE_URL = "https://checkmynexthome.co.uk";

// The environment name drives the play-site behaviours (the TEST label,
// the search-engine lockout, the sitemap). Only "production" is the real
// site; everything else — the play site, local builds — is a test
// environment. The setting is documented in .env.example.
export function isProductionEnv(
  env: string | undefined = process.env.NEXT_PUBLIC_SITE_ENV,
): boolean {
  return env === "production";
}

// M2.8 — the TEST marker. Every page on a test environment carries it.
// It is tied to the environment name, never hand-edited per site: it
// shows on every environment EXCEPT the real one. The play site (and
// local builds) leave NEXT_PUBLIC_SITE_ENV unset or set to "play";
// the real server sets it to "production" at launch (M12/M13), which
// is the only value that hides it. The setting is documented in
// .env.example.
//
// Founder ruling, 17 Nov 2026: the marker is no longer the amber
// strip M2.8 shipped — the strip sat across the top of every page
// and spoiled the founder's look-and-feel evaluation of the play
// server. It is now a small black label, "Test site", in the page's
// top-right corner, and nothing more.
export const TEST_LABEL_TEXT = "Test site";

export function showTestLabel(env: string | undefined = process.env.NEXT_PUBLIC_SITE_ENV): boolean {
  return !isProductionEnv(env);
}

// M5.13 / decisions D15 + D18 — the company-ownership feature flag.
// The loader files HM Land Registry's CCOD/OCOD company-ownership
// datasets and the Companies House snapshots (migration 0016), but
// filing is preparation only: while this flag is false, nothing
// user-facing may read those tables or surface anything they hold.
//
// The flag is a SETTING, not a hardcoded value (founder, 10 Dec
// 2026): it reads COMPANY_OWNERSHIP_ENABLED from the server's
// environment file and defaults to false when unset, blank, or
// invalid. That is the kill switch: flipping it off is one env
// line plus a container restart — no code change, no CI, no
// rebuild — and flipping it on is the same. The founder's ruling
// of 10 Dec 2026 supersedes D18's AND condition (written
// clause-3.2 answer + go): the feature goes ahead WITHOUT HM
// Land Registry's answer, and if the Agency rejects the use in
// future the flag is the kill. Only the word "true" turns it on;
// any other value falls back to false with a warning, so a typo
// can never switch it on by accident.
//   - It is deliberately NOT a NEXT_PUBLIC_ value: the flag
//     gates server-side serving only, and a build-time inline
//     would make the kill need a rebuild — the one thing the
//     switch exists to avoid.
//   - Switching it off needs no cache purge: the bundle-cache
//     shape rule (lib/bundle-cache.ts) treats a cached bundle
//     whose companyOwnership key disagrees with the flag as
//     stale, so the next check rebuilds it. The filed data
//     stays in place, unserved, exactly as the D32 pattern
//     requires. If the Agency ever requires the filed data
//     itself to go, that is a loader-side deletion, never
//     this flag — and it is never done on the assistant's
//     initiative.
//   - Turning it on takes the founder's word, and only after
//     the national load has filed: with no filed rows the
//     section has nothing to serve.
function resolveCompanyOwnershipEnabled(): boolean {
  const raw = process.env.COMPANY_OWNERSHIP_ENABLED;
  if (raw === undefined) return false;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return false;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  console.warn(
    `[company-ownership] Ignoring invalid COMPANY_OWNERSHIP_ENABLED=${JSON.stringify(raw)} — expected "true" or "false". Falling back to false (off).`,
  );
  return false;
}

export const COMPANY_OWNERSHIP_ENABLED = resolveCompanyOwnershipEnabled();

// INDUSTRIAL_SITES_ENABLED (plan step M6.32, decision D60):
// whether a detailed report's What's Nearby section serves
// the regulated industrial sites the Environment Agency's
// Pollution Inventory holds within two miles — the sites,
// their operators, their permit references, and the
// releases to air their operators reported for the latest
// filed year. Unlike company ownership above, this flag
// ships ON: the founder's ruling of 16 November 2026 is
// "serve it now — switch off if the EA objects", taken with
// the dataset's position in view (the EA Conditional Licence
// permits commercial and non-commercial exploitation "by
// including it in your own product or application"; the
// dataset page's Special Conditions speak of internal or
// personal use and a one-year permitted-use period, and the
// Agency's written answer to the project's direct question
// — asked 16 November 2026, answered with a pointer the
// same day, followed up the same day — is outstanding).
// The serving it gates was designed for the flip: while the
// flag is off the bundle's industrialSites key is ABSENT
// entirely (the D32 pattern — a consumer cannot tell
// whether the data is filed, unfiled or switched off), the
// filed data stays in place unserved, and the bundle cache
// needs NO purge — its shape rule holds the flag's state
// and the bundle's key in agreement, so a flip simply
// rebuilds on the next check (proven by the flip drill in
// tests/industrial-sites.test.ts). An EA objection in any
// form flips this constant off immediately; it is never
// flipped back on the assistant's initiative — re-enabling
// takes the founder's word plus the Agency's written
// clearance. If the Agency's answer ever requires the filed
// data itself to go, the deletion path is
// deletePollutionInventory in
// loaders/load-pollution-inventory.mjs plus removing the
// loader from the runner's schedule, in the same commit
// (docs/backend-m6.32.md).
export const INDUSTRIAL_SITES_ENABLED = true;

// The detailed report's price in pence (plan step M9.4): the amount a
// payment is created for, from the same single source as
// the label below — the payment translator
// (lib/server/payments.ts) charges exactly this and no
// surface, route or client may name its own figure.
//
// The price is a SETTING (founder, 6 Dec 2026), not a hardcoded
// value: it reads REPORT_PRICE_PENCE from the environment — the
// server's env file, see .env.example — and defaults to 499
// (£4.99) when unset, blank, or invalid. An invalid value (not
// a whole number of pence, or over £1,000) falls back to 499
// with a warning, so a typo can never silently reprice the
// report — or zero-price it by accident. Zero IS a real setting,
// not a mistake: 0 means the report is free, served through
// the launch-window door (lib/report-door.ts's
// effectiveReportDoorState) with no payment step and no £0
// payment ever created. Changing the price is: set the
// variable, rebuild and deploy — the browser's copy is inlined
// at build time (NEXT_PUBLIC_ below), the server's copy is
// read at runtime.
const REPORT_PRICE_PENCE_DEFAULT = 499;
// The most the report may cost: £1,000. Above this is a
// misplaced value, not a price — the fallback engages.
const REPORT_PRICE_PENCE_MAX = 100_000;

function resolveReportPricePence(): number {
  // The runtime value wins: it is what the server charges, and
  // it is read fresh on every start. The NEXT_PUBLIC_ copy is
  // the one inlined into the browser bundle at build time —
  // the fallback for contexts with no runtime value (the
  // browser, and a build that never saw one). Both are wired
  // from the same single env line (docker-compose.yml), so on
  // a proper deploy — set the variable, rebuild, deploy —
  // they agree.
  const raw = process.env.REPORT_PRICE_PENCE ?? process.env.NEXT_PUBLIC_REPORT_PRICE_PENCE;
  if (raw === undefined) return REPORT_PRICE_PENCE_DEFAULT;
  const trimmed = raw.trim();
  if (trimmed === "") return REPORT_PRICE_PENCE_DEFAULT;
  if (!/^\d+$/.test(trimmed)) {
    console.warn(
      `[price] Ignoring invalid REPORT_PRICE_PENCE=${JSON.stringify(raw)} — not a whole number of pence. Falling back to ${REPORT_PRICE_PENCE_DEFAULT}p.`,
    );
    return REPORT_PRICE_PENCE_DEFAULT;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed > REPORT_PRICE_PENCE_MAX) {
    console.warn(
      `[price] Ignoring invalid REPORT_PRICE_PENCE=${JSON.stringify(raw)} — over £1,000. Falling back to ${REPORT_PRICE_PENCE_DEFAULT}p.`,
    );
    return REPORT_PRICE_PENCE_DEFAULT;
  }
  return parsed;
}

export const REPORT_PRICE_PENCE = resolveReportPricePence();

// True when the report is free (price 0): the door serves the
// launch-window form and no payment is ever started.
export const REPORT_IS_FREE = REPORT_PRICE_PENCE === 0;

// The label's form (£4.99): the same shape as lib/admin.ts's
// formatMoney for GBP, kept local so this module — imported by
// client components — never pulls in the admin module.
function formatReportPrice(pence: number): string {
  return `£${(pence / 100).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

// The detailed report's price, as a label (plan step M7.6,
// fold-in F4 of its gap check): the £4.99 is the NORMAL price
// in every state of the door (launch pricing, decided
// 14 Nov 2026 — a free launch window first, then straight
// £4.99 a report, shown as the normal price throughout,
// never a "was" price). Until this constant existed the
// price lived as literals in the truncation builder, the
// section upsells and the shortlist buttons; every surface
// that names the price now reads it from here, so the door,
// the buy bar and M9.6's window lines share one source.
// Derived from the pence value above, so the label and the
// charged amount can never disagree.
export const REPORT_PRICE_LABEL = formatReportPrice(REPORT_PRICE_PENCE);

// The report door's state (plan step M7.6, ruling R1 of its
// gap check): what /report does when a visitor reaches it.
//   "holding" — reports are not on sale yet: the page says
//     so plainly, shows the £4.99 as the normal price, what
//     the report will contain, the sample-report route and
//     a route back to the free check. No checkout, no email
//     capture (M7.6's build — the only state that exists).
//   "window" — the free launch window (D44): the door
//     offers the report free with £4.99 still shown as the
//     normal price; the exact surface lines are pinned at
//     M9.6's build, which fills this state in.
//   "paid" — the live payment page (M9): the merged payment
//     page with the Stripe element embedded. M9.6 fills
//     this state in.
// Like the flags above, the state is a checked-in constant,
// not an environment variable: moving the door is a
// reviewed code change, visible in the commit history,
// never a runtime flip. It sat at "holding" until M9.6
// filled both remaining states and landed it on "paid"
// with fulfilment behind it (the webhook, the claim and
// the worker) — the play site runs sandbox keys, so a
// live test-buy is safe there, and the window's opening
// is a go-live act that gets its own later flip commit.
// The NATION HOLD filters this state per arrival
// (founder ruling, 22 Nov 2026 — Road B;
// effectiveReportDoorState in lib/report-door.ts):
// Scotland and Northern Ireland render "holding"
// whatever this constant says, until their own
// milestone lifts the hold.
// No surface renders a state's wording while the door
// stands in another (the pins in tests/report-door.
// test.ts).
export type ReportDoorState = "holding" | "window" | "paid";
export const REPORT_DOOR_STATE: ReportDoorState = "paid";
