import { REPORT_PRICE_LABEL, REPORT_PRICE_PENCE } from "./site";

// Check Together — the gift claim flow's pure half (plan
// step M7.13, decision D21; the claim shell, built in M7
// and wired to real orders at M9.6).
//
// This module holds everything about the flow that can be
// decided without a database or a clock on the wall: the
// copy, the served-state machine, the claim-attempt
// decisions, the email rules and the route shapes. The
// store and the mailer live behind their server seams
// (lib/server/gifts.ts, lib/server/gift-mailer.ts); M9.6
// creates tokens on paid orders and calls the same
// transitions this shell exercises.
//
// THE COPY is the finalised samples' verbatim text — the
// Check Together gift claim flow samples, founder-approved
// 18 Nov 2026 and folded into the Final Sample Master as
// views 17–27 (the conform pass of 19 Nov 2026 renumbered
// them: the set grew from seven states to eleven), are the
// sample authority for these surfaces, and the four landing
// texts are the D44(14) pins as replaced at the 18 Nov copy
// pass (Texts 1 and 2 in their original approved wording,
// Texts 3 and 4 in their shorter approved versions). Sample
// shelf commentary (the "In this sample…" and "Sample only
// — …" notes) is not product copy and appears nowhere here.
//
// Four pieces of copy in this module began as build drafts,
// because the original samples carried no state for them:
// the confirmation-pending screen (the adopted
// email-confirmation step's intermediate state), the
// send-failure line, the email-format error line, and the
// confirmation email itself. The founder approved all four
// on 19 Nov 2026; they were drawn as samples (workshop
// states 8–11) and folded into the Master as views 18–21,
// so they stand as sample-pinned copy like the rest.

// ----------------------------------------------------------------
// The lifecycle (D21, as amended 14 Nov 2026)
//
//   Issued    — created only on a paid order (M9.6).
//   Claimed   — bound to the claimant's email, NOT
//               consumed. Binding happens only when the
//               claimant clicks the confirmation link in
//               the email we send (the adopted
//               email-confirmation step, gap check item 1):
//               entering an email starts a pending
//               confirmation and binds nothing, so a typo
//               strands nothing.
//   Redeemed  — consumed when a report is delivered to
//               the bound email (M9.6's delivery path calls
//               the store's markRedeemed).
//   Expired   — 30 days after purchase. Expiry is DERIVED
//               at read time from expiresAt, never stored:
//               "at any point, if 30 days pass, Text 1 ends
//               it" — except that a redeemed gift is final
//               and keeps Text 2 (see giftServedState).
//
// A refund voids the order's gift while it is Issued or
// Claimed; a Redeemed gift stands (M9.8 — the refund
// transition in lib/server/refunds.ts performs the void;
// the status set here gains the terminal Voided state it
// writes). Voided is served before expiry at every read:
// a voided gift never reads "expired", never "already
// used", never "not recognised" — the voided text is its
// own (M9.8's draft samples, drawn outside the Final
// Sample Master per ruling R3 and awaiting the founder's
// fold-in approval).

export const GIFT_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;

export type GiftStatus = "issued" | "claimed" | "redeemed" | "voided";

export interface GiftRecord {
  token: string;
  // Stored normalised (trimmed, lower-cased) — see
  // normaliseEmail — in the form the visitor typed, so
  // delivery always goes to the typed address.
  // Comparisons canonicalise BOTH sides at read time
  // (canonicalEmail): a stored address may itself be
  // a variant form (dots, a +tag, googlemail.com),
  // and only the canonical forms decide whether two
  // addresses are the same mailbox (BUG-267). The old
  // "comparisons never re-normalise stored values"
  // rule died with that fix.
  buyerEmail: string;
  claimantEmail: string | null;
  status: GiftStatus;
  // M9.6's order record id, carried so the gift can be
  // traced to (and voided with) its order at M9.8. Null
  // until M9.6 wires issuance.
  orderRef: string | null;
  // The test-data label (migration 0053): a gift from a
  // test order is a test gift — stamped at issue from
  // the delivery's own standing, and inherited by the
  // free report claimed from it.
  isTest: boolean;
  issuedAt: Date;
  expiresAt: Date;
  claimedAt: Date | null;
  redeemedAt: Date | null;
  // The refund void (M9.8): when the issuing order's
  // completed full refund voided this gift. Terminal —
  // a voided gift is never re-served as claimable, and
  // the auto-apply lookup only finds Claimed gifts, so
  // a voided gift can never start a new order.
  voidedAt: Date | null;
  // The pending confirmation: the email awaiting its
  // round-trip and the credential the emailed link
  // carries. Replaced wholesale on every new claim
  // attempt, so only the latest link can bind; cleared
  // at binding.
  pendingEmail: string | null;
  pendingToken: string | null;
  pendingSentAt: Date | null;
}

// The states a visitor can be served. "claimed" (the
// dedicated claimed page) is reached only through the
// flow — the binding confirmation or the resume entry —
// so it is not a state giftServedState returns for the
// claim route; the claimed route checks the record
// itself (status claimed, in date).
export type GiftServedState =
  "not-recognised" | "claim" | "claimed-guard" | "already-used" | "expired" | "voided";

// The BUG-325 follow-up's reason: why the visit's gift
// was gone at intent time — the two ways a gift can go
// that the payment page can name (expired, or already
// used). A voided gift names neither (M9.8: a voided
// gift never reads "expired", never "already used"), so
// it carries no reason and the page keeps the
// both-causes line.
export type GiftGoneReason = "expired" | "already-used";

// The served state for the claim route, in the plan's
// precedence: the void stands first among the stored
// states (a refund's act, never re-read as expiry even
// after the 30 days), redemption is final (Text 2 even
// after the 30 days), expiry ends everything unredeemed
// (Text 1 — including a claimed-but-unused gift), a
// bound gift guards itself (Text 3's page), and an
// unclaimed in-date gift offers the claim form.
export function giftServedState(record: GiftRecord | null, now: Date): GiftServedState {
  if (!record) return "not-recognised";
  if (record.status === "voided") return "voided";
  if (record.status === "redeemed") return "already-used";
  if (now.getTime() > record.expiresAt.getTime()) return "expired";
  if (record.status === "claimed") return "claimed-guard";
  return "claim";
}

// Whether the dedicated claimed page may serve for this
// record: bound, unconsumed, in date.
export function giftClaimedPageServes(record: GiftRecord | null, now: Date): boolean {
  return (
    record !== null && record.status === "claimed" && now.getTime() <= record.expiresAt.getTime()
  );
}

// ----------------------------------------------------------------
// Email rules (gap-check fold-in G9, adopted; BUG-267)
//
// Two functions, two jobs — never one for the other:
//   - normaliseEmail trims and lower-cases. It is the
//     STORAGE normaliser: every write path stores the
//     address the visitor typed, in this form, so the
//     report and every email are always sent to the
//     typed address, never rewritten.
//   - canonicalEmail is the MATCHING identity: two
//     addresses are the same mailbox iff their
//     canonical forms are equal. Every comparison —
//     claim, order-time gift lookup, spend lookup,
//     order and delivery lookups, the test allowlist —
//     canonicalises BOTH sides at read time, because a
//     stored address may itself be a variant form.
//     (The old "comparisons never re-normalise stored
//     values" rule died with BUG-267: it held only
//     while the normaliser was trim+lowercase.)
//
// The canonical rule (BUG-267, founder 25 Nov 2026):
// Gmail treats several spellings as one inbox, and
// the gift must too, or a variant order never spends
// the gift and every paid order mints a fresh one —
// the "endless stream" the founder proved. The rule:
// strip the +tag; drop dots from the local part for
// gmail/googlemail ONLY; lowercase; map googlemail.com
// to gmail.com. Plus-tags are stripped GLOBALLY:
// subaddressing (RFC 5233) is supported by every
// major consumer provider (Gmail, Outlook, iCloud,
// Yahoo, Proton), so a +tag is a tag, not a mailbox.
// Dots are Gmail-only: at Yahoo, Outlook and the rest
// a dot is part of the mailbox (first.last@yahoo.com
// is a different mailbox from firstlast@yahoo.com),
// and stripping them there would conflate two
// different people's mail. The pre-BUG-267 "accepted
// limit" — plus-addressing deliberately NOT policed,
// "disproportionate for a £4.99 gift" — is withdrawn:
// this session proved it charges a gift holder £4.99
// for a report the gift should have covered, and
// keeps the gift offer standing after every variant
// order.

export function normaliseEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

// The mailbox identity: the form two addresses share
// iff they are the same inbox. Idempotent, and safe
// on an already-normalised address — canonicalising
// twice answers the same form.
export function canonicalEmail(raw: string): string {
  const normalised = normaliseEmail(raw);
  const at = normalised.indexOf("@");
  if (at <= 0) return normalised;
  let local = normalised.slice(0, at);
  let domain = normalised.slice(at + 1);
  // The +tag is a delivery tag, not a mailbox — strip
  // it, whatever the provider (see the rules above).
  const plus = local.indexOf("+");
  if (plus >= 0) local = local.slice(0, plus);
  // Dots are meaningless ONLY at Gmail (and its
  // googlemail.com alias, which is the same inbox):
  // drop them from the local part there, and map the
  // alias domain onto gmail.com. Everywhere else the
  // dots stand — they are part of the mailbox.
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

// The form's shape check — deliberately permissive (one
// @, non-empty sides, a dot in the domain, no spaces).
// It exists to catch typos of shape, not to judge
// addresses; deliverability is the confirmation
// round-trip's job.
export function isEmailShape(candidate: string): boolean {
  if (candidate.length === 0 || candidate.length > 254) return false;
  if (/\s/.test(candidate)) return false;
  const at = candidate.indexOf("@");
  if (at <= 0 || at !== candidate.lastIndexOf("@")) return false;
  const domain = candidate.slice(at + 1);
  return (
    domain.length > 2 && domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".")
  );
}

// ----------------------------------------------------------------
// The token form
//
// The token is the credential: long and un-guessable
// (the M8.6 standard; the sample's short mock slug is
// illustrative and is never built literally). Generation
// lives with the store (lib/server/gifts.ts — 24 random
// bytes, 32 base64url characters); this is the form a
// route accepts before it spends a database read.

export const GIFT_TOKEN_FORM = /^[A-Za-z0-9_-]{24,64}$/;

export function isGiftTokenForm(candidate: string): boolean {
  return GIFT_TOKEN_FORM.test(candidate);
}

// The strictly functional gift cookie (D21; D44(12);
// test T-LEG-02): set only during a gift visit — when a
// claim binds, and when the bound holder resumes — so
// M9's payment surface can show the 'gift applied'
// banner during that visit. Gift STATE is never held in
// it: state lives server-side against the email and
// survives sessions and devices; the cookie's value is
// the gift token, read only by the server. Its naming
// line stands in the Privacy policy's Cookies card —
// the founder approved the sentence on 19 Nov 2026 and
// it is pinned in tests/privacy-copy.test.ts.
export const GIFT_COOKIE_NAME = "cmnh-gift";

// The claim form's entry cookie — a one-shot flash, not
// gift state. When a submitted address fails the shape
// check, the claim route sets this cookie to the address
// just typed (normalised, as the flow judges it) on its
// redirect back to the claim page; the page reads it
// once, only alongside ?error=email, and stands the
// entry in the field under the error line — Master view
// 18 draws the bad entry standing, so the visitor
// corrects it rather than retyping from scratch. The
// address itself never rides the URL (the
// /search/failed ?postcode= pattern is for postcodes; an
// email in a query string would persist in browser
// history and server logs), is never written to the
// gift store, never logged, and never reaches journey
// counting (route patterns derive from the pathname
// only). httpOnly, scoped to the gift's own path, gone
// in minutes — and every claim attempt that gets past
// the shape check clears it, so it cannot outlive the
// correction it exists for.
export const GIFT_ENTRY_COOKIE_NAME = "cmnh-gift-entry";
export const GIFT_ENTRY_COOKIE_MAX_AGE_S = 300;

// ----------------------------------------------------------------
// Routes — the claim flow's own shapes. The claim page is
// reached only via the gift link; nothing on the site
// links here (the D21 surprise rule).

export function giftClaimPath(token: string): string {
  return `/gift/${token}`;
}

export function giftClaimedPath(token: string): string {
  return `/gift/${token}/claimed`;
}

export function giftConfirmPath(token: string, pendingToken: string): string {
  return `/gift/${token}/confirm/${pendingToken}`;
}

export function giftClaimPostPath(token: string): string {
  return `/gift/${token}/claim`;
}

// ----------------------------------------------------------------
// The claim page's view
//
// The page serves by STATE, always — the record decides.
// Three presentation flags ride the redirects back from
// a claim attempt (the journey's query-flag pattern —
// the unplaced notice's ?notice= is the precedent): they
// select a presentation of the state the record is
// already in, and can never create one. A flag that
// doesn't fit the state is ignored: ?sent= on a bound
// gift still serves the guard screen, ?refused= on an
// expired gift still serves Text 1. The one piece of
// visitor data a presentation may carry is the just-typed
// entry on the format-error presentation (view 18), and
// it arrives by the entry cookie, never the URL — see
// GIFT_ENTRY_COOKIE_NAME above. It pre-fills a field; it
// selects nothing.

export type GiftClaimVariant = "claim" | "same-email" | "different" | "pending";

export type GiftClaimPageView =
  | {
      kind: "card";
      variant: GiftClaimVariant;
      pendingEmail?: string;
      // BUG-271: the pending screen's two presentations
      // — the success state (default) and the
      // change-email form (?change-email=1). resent
      // carries the ?resent=1 confirmation line.
      pendingForm?: boolean;
      resent?: boolean;
      emailError?: boolean;
      entryEmail?: string;
      sendFailed?: boolean;
      // BUG-346: the claim form with the rate-limit
      // line (?error=rate-limited) — the attempt was
      // refused for trying too often.
      rateLimited?: boolean;
    }
  | { kind: "closed"; variant: "used" | "expired" | "not-recognised" | "voided" };

export interface GiftClaimFlags {
  // ?refused=same-email — the attempt just refused was
  // the buyer's own email (Text 4 over the form).
  refusedSameEmail?: boolean;
  // ?sent=1 — a confirmation email has just been sent;
  // serves the pending screen while a pending stands.
  sent?: boolean;
  // ?resent=1 — BUG-271: the visitor just re-sent the
  // confirmation to the SAME address; serves the
  // pending screen with the resent confirmation line.
  // The claim route only mints it when the record's
  // pending already carries the submitted address.
  resent?: boolean;
  // ?change-email=1 — BUG-271: the visitor asked to
  // correct the address; serves the pending screen's
  // change-email form (the old view-20 form) while a
  // pending stands.
  changeEmail?: boolean;
  // ?sendfailed=1 — the send just failed; the claim form
  // again, with the failure line.
  sendFailed?: boolean;
  // ?error=rate-limited — BUG-346: the attempt was
  // refused for trying too often; the claim form with
  // the rate-limit line.
  rateLimited?: boolean;
  // ?error=email — the submitted address failed the
  // shape check; the claim form with its inline error.
  emailError?: boolean;
  // The address just typed, when the shape check has
  // just refused it — read by the page from the entry
  // cookie, only alongside ?error=email. Stands in the
  // field under the error line (view 18). Since the fix
  // batch of 19 Nov 2026 (BUG-029) the send-failure
  // presentation carries it the same way: the route
  // re-arms the cookie on ?sendfailed=1 and the page
  // reads it alongside that flag too, so a transient
  // failure never costs the visitor their typed address.
  entryEmail?: string;
}

export function giftClaimPageView(
  record: GiftRecord | null,
  now: Date,
  flags: GiftClaimFlags,
): GiftClaimPageView {
  const state = giftServedState(record, now);
  if (state === "not-recognised") return { kind: "closed", variant: "not-recognised" };
  if (state === "voided") return { kind: "closed", variant: "voided" };
  if (state === "already-used") return { kind: "closed", variant: "used" };
  if (state === "expired") return { kind: "closed", variant: "expired" };
  if (state === "claimed-guard") return { kind: "card", variant: "different" };
  // state === "claim"
  if (flags.refusedSameEmail) return { kind: "card", variant: "same-email" };
  if (flags.resent && record && record.pendingEmail) {
    return { kind: "card", variant: "pending", pendingEmail: record.pendingEmail, resent: true };
  }
  if (flags.changeEmail && record && record.pendingEmail) {
    return {
      kind: "card",
      variant: "pending",
      pendingEmail: record.pendingEmail,
      pendingForm: true,
    };
  }
  if (flags.sent && record && record.pendingEmail) {
    return { kind: "card", variant: "pending", pendingEmail: record.pendingEmail };
  }
  if (flags.sendFailed)
    return { kind: "card", variant: "claim", sendFailed: true, entryEmail: flags.entryEmail };
  if (flags.emailError) {
    return { kind: "card", variant: "claim", emailError: true, entryEmail: flags.entryEmail };
  }
  // BUG-346: the rate-limit refusal serves the claim
  // form with its own line — the click was heard, and
  // the visitor knows to try again in a moment.
  if (flags.rateLimited) return { kind: "card", variant: "claim", rateLimited: true };
  return { kind: "card", variant: "claim" };
}

// ----------------------------------------------------------------
// The claim-attempt decision
//
// One function decides every form submission, so the
// route handler only executes. The record and the
// submitted email are already normalised by the caller;
// the comparisons below canonicalise BOTH sides
// (canonicalEmail), because the record's stored address
// may itself be a variant form of the submitted one
// (BUG-267) — a holder returning with a +tag, dots or
// googlemail.com is the same mailbox, and the buyer's
// own variant is still the buyer's own.

export type ClaimAttempt =
  // The state page stands (redeemed or expired): the
  // form is not part of those screens; a stray post
  // changes nothing.
  | { kind: "closed" }
  // The buyer's own email on an unclaimed gift: refused
  // politely under Text 4, and NOTHING is written — the
  // link stays valid and any pending confirmation for
  // another address survives untouched ("Nothing is
  // used up").
  | { kind: "same-email" }
  // A different email on an unclaimed gift: (re)start
  // the pending confirmation for this address and send
  // the confirmation email. Nothing binds until the
  // emailed link is clicked.
  | { kind: "send-confirmation"; email: string }
  // The bound email entered on a claimed gift: the
  // holder is recognised and goes through to the
  // claimed page (resume — abandoning after claiming
  // burns nothing, test (g)).
  | { kind: "resume" }
  // Any other email on a claimed gift — including the
  // buyer's own: refused under Text 3. PRECEDENCE
  // (adopted gap check item 3): once a gift is bound,
  // the claimed-with-a-different-email text wins over
  // the buyer-own-email text, because Text 4's "your
  // link is still valid — send it to them" would be
  // false for the buyer once someone has claimed.
  | { kind: "refused-claimed" };

export function decideClaimAttempt(
  record: GiftRecord,
  normalisedEmail: string,
  now: Date,
): ClaimAttempt {
  const state = giftServedState(record, now);
  if (state === "already-used" || state === "expired" || state === "voided")
    return { kind: "closed" };
  if (state === "claimed-guard") {
    return canonicalEmail(normalisedEmail) === canonicalEmail(record.claimantEmail ?? "")
      ? { kind: "resume" }
      : { kind: "refused-claimed" };
  }
  // state === "claim"
  if (canonicalEmail(normalisedEmail) === canonicalEmail(record.buyerEmail))
    return { kind: "same-email" };
  return { kind: "send-confirmation", email: normalisedEmail };
}

// ----------------------------------------------------------------
// Copy — the samples' verbatim text (Master views 17–27).
// **…** marks the samples' bold, rendered by the page
// (the lib/site-pages.ts convention).

// View 17 — Claim (the happy path). The heading and
// explanation continue the delivery email's gift block
// (Master view 11: same brass card family, tag and
// voice — adopted gap check item 2).
export const GIFT_CLAIM_HEADING = "You've been given a free home check";
export const GIFT_CLAIM_BODY =
  "Someone who bought a full report from us has passed you a free one. It's for **any home** you're thinking about — just tell us your email address and the gift is yours.";
export const GIFT_EMAIL_LABEL = "Your email address";
export const GIFT_EMAIL_PLACEHOLDER = "e.g. you@example.co.uk";
export const GIFT_CLAIM_BUTTON = "Claim my free report";
export const GIFT_CLAIM_FINE_PRINT =
  "The gift is valid for 30 days from the day the report was bought, and it can be claimed once — so use the email address you'll order your report with.";

// View 23 — Same email as the buyer (Text 4, D44(14), in
// its shorter 18 Nov 2026 approved version). Served on
// the claim page with the claim form below it.
export const GIFT_SAME_EMAIL_HEADING = "This gift is for someone else";
export const GIFT_SAME_EMAIL_BODY =
  "This gift came with a report you bought, so it can't be claimed with the same email address. Nothing is used up — your link is still valid. Send it to the person choosing the home with you, and they can claim a free full report for any home.";

// View 24 — Claimed with a different email (Text 3,
// D44(14), shorter approved version). The claim page's
// form for a bound gift: the button is "Continue", the
// field's placeholder speaks to the holder ("The address
// you claimed it with", the sample's own), and the
// helper line is the sample's.
export const GIFT_DIFFERENT_HEADING = "This gift is already claimed";
export const GIFT_DIFFERENT_BODY =
  "Someone has claimed this gift with a different email address, and it can only be used with that address. If it was you, enter the same address below — if someone forwarded you this link after claiming it, only they can use it.";
export const GIFT_DIFFERENT_PLACEHOLDER = "The address you claimed it with";
export const GIFT_DIFFERENT_BUTTON = "Continue";
export const GIFT_DIFFERENT_HELPER =
  "If you claimed this gift yourself, entering that same address here will take you through to checking a home.";

// View 22 — Claimed: the dedicated claimed page's
// confirmation card, with its pill and its own postcode
// search field (placement ruling, 18 Nov 2026).
export const GIFT_CLAIMED_CHIP = "Gift saved to your email address";
export const GIFT_CLAIMED_HEADING = "Your free report is claimed";
export const GIFT_CLAIMED_BODY =
  "This gift is now yours, and it stays tied to the email address you claimed it with. When you're ready, find the home below and order its full report using that same email address — **we'll apply your free report for you, so there's nothing to pay.**";
export const GIFT_CLAIMED_SEARCH_HEADING = "Check a home now";

// View 25 — Already used (Text 2, D44(14), original
// approved wording in full, the support line included).
export const GIFT_USED_HEADING = "This gift has already been used";
export const GIFT_USED_BODY =
  "The free report from this gift link has already been delivered, so the link can't be used again. If the report was delivered to you, you'll find it in the email we sent when it was ready. If you think something has gone wrong, email us at support@checkmynexthome.co.uk and we'll look into it.";
export const GIFT_USED_SEARCH_HEADING = "Check another home";
export const GIFT_SUPPORT_EMAIL = "support@checkmynexthome.co.uk";

// The closing clause the expired and voided bodies share:
// what a full report costs — or that it is free, when the
// price is zero (founder, 6 Dec 2026). One clause so the
// two bodies can never disagree about the price. At the 499
// default both bodies read exactly as before.
const REPORT_COST_CLAUSE =
  REPORT_PRICE_PENCE === 0
    ? "and a full report is free"
    : `and a full report costs ${REPORT_PRICE_LABEL}`;

// View 26 — Expired (Text 1, D44(14), original approved
// wording in full).
export const GIFT_EXPIRED_HEADING = "This gift link has expired";
export const GIFT_EXPIRED_BODY = `This free report gift was valid for 30 days from the day the report was bought, and that time has run out, so the link no longer works. Gift links can't be extended or replaced. You can still check any home on our website — the headline facts are free — ${REPORT_COST_CLAUSE}.`;
export const GIFT_EXPIRED_SEARCH_HEADING = "Check a home anyway";

// View 27 — Link not recognised: its own plain page
// (founder-confirmed, 18 Nov 2026). It confirms no state
// — a made-up link and a miscopied real one get exactly
// the same answer.
export const GIFT_NOT_RECOGNISED_HEADING = "This link doesn't work";
export const GIFT_NOT_RECOGNISED_BODY =
  "This gift link may have been copied incompletely, so we can't find the gift it belongs to. You can still check any home on our website — the headline facts are free.";
export const GIFT_NOT_RECOGNISED_SEARCH_HEADING = "Check a home";

// Voided (M9.8) — DRAFT copy, drawn in the M9.8 draft
// samples outside the Final Sample Master (ruling R3),
// in the closed screens' own manner: it says what
// happened (the refund ended the gift), what it means
// for the visitor (nothing was used up by them) and the
// road onward, in the expired screen's own closing form.
// It never borrows the expired, used or not-recognised
// words — the gift did not run out, was not spent and
// is not a bad link.
export const GIFT_VOIDED_HEADING = "This gift was voided";
export const GIFT_VOIDED_BODY = `The report this gift came with was refunded, and a refund ends the gift that came with it — so this link no longer works. Nothing was used up by you, and no report was delivered against this gift. You can still check any home on our website — the headline facts are free — ${REPORT_COST_CLAUSE}.`;
export const GIFT_VOIDED_SEARCH_HEADING = "Check a home anyway";

// The search block the claimed, used, expired and
// not-recognised screens carry (the samples' line,
// verbatim on all four).
export const GIFT_SEARCH_LINE = "Enter a postcode to see the headline facts for a home, free.";

// ----------------------------------------------------------------
// The confirmation step's copy — views 18–21. These began
// as build drafts (no sample existed when the shell was
// built); the founder approved all four texts on 19 Nov
// 2026, they were drawn as samples and folded into the
// Master, and the conform pass of the same day pinned
// them here like the rest. The {email} in the pending
// body is the address the visitor just entered.

// View 20 — the confirmation-pending screen: the form
// below the body stands pre-filled with the address the
// link went to, under the sample's own button and its
// short fine print (the claim screen's longer fine print
// stays the claim screen's).
export const GIFT_PENDING_HEADING = "Check your email to finish claiming";
export const GIFT_PENDING_BODY =
  "We've sent a confirmation email to **{email}**. Click the link in it and the gift is yours — it stays tied to that address. The gift isn't claimed until you click, so if the address looks wrong, enter it again below and we'll send a fresh link.";
export const GIFT_PENDING_BUTTON = "Send a fresh link";
export const GIFT_PENDING_FINE_PRINT =
  "The gift is valid for 30 days from the day the report was bought, and it can be claimed once.";

// BUG-271 (25 Nov 2026, founder's own live test): the
// pending screen read as if nothing had happened — the
// same form stood after the click, and resending
// refreshed the same UI with no confirmation. The
// pending screen's DEFAULT state is now the success
// state below: a tick, the address as plain text (never
// a field), resend as a quiet link that confirms when
// used, and a change-it link that brings the form
// back. The form state above is now only the
// change-email state. The gift is still NOT claimed
// until the emailed link is clicked — the success
// state says the email is sent, never that the claim
// is complete.
export const GIFT_PENDING_SUCCESS_HEADING = "You're nearly there";
export const GIFT_PENDING_SUCCESS_BODY =
  "Check your inbox — we've sent a confirmation email to **{email}**. Click the link in it and the gift is yours — it stays tied to that address. The gift isn't claimed until you click.";
export const GIFT_PENDING_RESENT_LINE =
  "We've sent another email to **{email}** — it should arrive in a moment. Check your spam folder if you don't see it.";
export const GIFT_PENDING_RESEND_LABEL = "Didn't get it? Send it again";
export const GIFT_PENDING_CHANGE_LABEL = "Wrong email? Change it";

// View 19 — the send-failure line over the claim form.
export const GIFT_SEND_FAILED_LINE =
  "We couldn't send the confirmation email just now — nothing has been claimed. Check the address and try again.";

// BUG-346 — the rate-limit line over the claim form:
// the attempt was heard but refused for trying too
// often. It names no limit size or window.
export const GIFT_RATE_LIMITED_LINE = "Too many attempts — please try again in a moment.";

// View 18 — the email-format error, inline under the
// claim form's field.
export const GIFT_EMAIL_ERROR = "Enter an email address, like you@example.co.uk";

// View 21 — the confirmation email (minimal and
// functional in dress; the email template machinery is
// M8.6's, which conforms this email's dress when it
// builds — the words stand).
export const GIFT_CONFIRM_SUBJECT = "Confirm your free report gift";
export const GIFT_CONFIRM_INTRO =
  "You asked to claim a free detailed report gift on Check My Next Home. Click the link below to confirm this email address and finish claiming:";
export const GIFT_CONFIRM_BUTTON = "Confirm and finish claiming";
export const GIFT_CONFIRM_FALLBACK = "Or copy this link into your browser:";
export const GIFT_CONFIRM_IGNORE =
  "The gift is then tied to this address. If you didn't ask for this, ignore this email — nothing has been claimed.";
