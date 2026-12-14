// The live pack's record helpers (scripts/live-pack.ts):
// the discard-registry line, the captured-email link
// reads, the loopback rewrite for followed links, and
// the buyer-allowlist gate. Pure functions — the pack
// script stays thin, and these are pinned by
// tests/live-pack-records.test.ts instead of only
// inside a server run.

import { canonicalEmail } from "./gift";
import { testBuyerEmails } from "./server/payments";

export type DiscardKind =
  "order" | "claim" | "gift" | "delivery" | "pdf" | "payment-event" | "bundle";

export type DiscardStatus = "created" | "removed" | "leftover";

export interface DiscardEntry {
  kind: DiscardKind;
  ref: string;
  detail: string;
  status: DiscardStatus;
  at?: Date;
}

function istStamp(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")} IST`;
}

// One discard-registry line:
//   <UTC ISO> <IST> kind=<kind> ref=<ref> <detail> status=<status>
// The registry (~/workspace/qa-cmnh/live-pack-discards.log)
// is the audit trail for every test order the pack
// places: created, then removed by cleanup — or
// leftover, where a run died before cleanup finished.
export function formatDiscardLine(entry: DiscardEntry): string {
  const at = entry.at ?? new Date();
  const utc = at.toISOString().replace(/\.\d{3}Z$/, "Z");
  return `${utc} ${istStamp(at)} kind=${entry.kind} ref=${entry.ref} ${entry.detail} status=${entry.status}`;
}

// The gift link in a captured delivery email:
// https://play.checkmynexthome.co.uk/gift/<token>.
// Tokens are base64url-ish (letters, digits, _ and -).
export function extractGiftToken(body: string): string | null {
  const match = /\/gift\/([A-Za-z0-9_-]{10,})/.exec(body);
  return match ? match[1] : null;
}

// The "View your report online" link in a captured
// delivery email: /report/view?token=<signed>.
export function extractViewUrl(body: string): string | null {
  const match = /https?:\/\/[^\s"'<>]*\/report\/view\?[^\s"'<>]*/.exec(body);
  return match ? match[0] : null;
}

// Captured emails carry public play links; the pack
// browser runs against the loopback app, so followed
// links are rewritten onto it. The path and query —
// the token included — are what matter, and the
// signature is origin-independent.
export function toLoopback(url: string): string {
  const parsed = new URL(url);
  if (parsed.hostname === "127.0.0.1" && parsed.port === "3000") return url;
  return `http://127.0.0.1:3000${parsed.pathname}${parsed.search}`;
}

// The buyer gate (fail-closed): the pack only ever
// pays with an email on the server's TEST_BUYER_EMAILS
// allowlist, so its order runs in the Stripe test lane
// (test_order true) and never touches live money.
// Canonicalisation is the codebase's own (BUG-267):
// a +tag variant of an allowlisted address is the
// same tester.
export function isPackBuyerEmail(
  email: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return testBuyerEmails(env).includes(canonicalEmail(email));
}
