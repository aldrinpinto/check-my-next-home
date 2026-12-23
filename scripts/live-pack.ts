// The daily live pack (founder-approved 14 Dec 2026):
// the critical flows, run against the PLAY site
// itself — play.checkmynexthome.co.uk's own server —
// once a day, at a quiet hour, kept very light.
//
// WHAT IT PROVES, in order:
//   1. Landing search (timed): type in the search box,
//      suggestions appear, pick a home, the check
//      completes — the visitor's front door, end to
//      end. The typed submit's robot check is NOT in
//      this pack: the real Turnstile widget never
//      completes in headless Chromium on this host
//      (probed 14 Dec 2026 — the challenge runs and
//      runs, no token, the page answers "The robot
//      check could not run"), so the pack navigates by
//      picks, which need no robot check; the typed
//      submit stays a manual founder check.
//   2. A paid report bought with the sandbox card
//      (4242 4242 4242 4242) in the Stripe test lane,
//      fulfilled, delivered, its gift link read.
//   3. The Check Together gift claimed by email
//      confirmation, and a free report taken on it.
//   4. Both reports opened through their delivery
//      links, rendering.
//   5. Fulfilment, the health check's way: the REAL
//      worker service, the delivery record standing,
//      the stored PDF reading back as a real PDF, the
//      delivery email composed — and the sale alert
//      captured, not sent.
//
// THE TIMING MEMBER is not in this file: the cold
// probe in ~/workspace/qa-cmnh/scaling-check.sh
// (one cold postcode per measurement, failure log
// ~/workspace/qa-cmnh/cold-timing-failures.log)
// already runs every 30 minutes, and the daily
// wrapper (~/workspace/qa-cmnh/live-pack-run.sh)
// runs one cycle of it as the pack's timing member
// before invoking this script. This file does NOT
// re-implement it.
//
// HOME: the play server host, from the checkout,
// under the fulfil lock — exactly like
// scripts/fulfilment-health-check.ts:
//   flock /home/ubuntu/fulfil-reports.lock npx -y tsx scripts/live-pack.ts
// The lock is the whole point: while it is held the
// minute worker skips its pass, so the pack's own
// in-process worker pass is the one that fulfils the
// pack's claims — and the delivery emails are
// captured on loopback instead of sent. Without the
// lock the minute cron could fulfil first and the
// founder's inbox would get the delivery.
//
// NO REAL EMAIL LEAVES, except one: the delivery
// emails, the sale alert and the failure notices are
// all captured on loopback (REPORT_MAILER_CAPTURE_URL,
// set in-process before the worker exists). The gift
// confirmation email is sent by the app itself to
// the claimant address — which is why the claimant
// is livepack-claimant@example.invalid: Resend
// accepts it, delivery fails nowhere, and the pack
// reads the confirm link from the live gift_tokens
// row instead of a mailbox. The gift-claimed notice
// goes to the buyer inbox for real (the app sends
// it; no capture seam reaches the app process) —
// one test-marked email per run, in the residue list
// below. The buyer is the allowlisted Yahoo
// (TEST_BUYER_EMAILS), so the order runs in the
// Stripe test lane and never touches live money;
// the gate below refuses to pay otherwise.
//
// TEST DATA: the play site stamps is_test on every
// write (NEXT_PUBLIC_SITE_ENV=play), and the pack's
// orders carry test_order too. Every record the pack
// creates is printed as a DISCARD line (see
// lib/live-pack-records.ts) and removed by the
// cleanup below — orders, claims, deliveries,
// delivery-log rows, payment events, gift tokens,
// stored PDFs. What CANNOT be removed stays, and is
// listed in docs/live-pack.md: journey-events rows
// (no link back to the claim), search_counts
// aggregates (test-flagged), the search_last_type
// row, Stripe test-mode objects, and the one
// gift-claimed email.
//
// SAFETY: the pre-flight guard refuses to run while
// a real claim waits or a notice is pending, as the
// health check does. Cleanup is best-effort and runs
// whatever the outcome. A cleanup failure after a
// proved run still fails the run: leftovers are the
// point of the second half.
//
// Usage (on the play server host, from the checkout,
// UNDER THE CRON'S OWN LOCK — see above):
//   flock /home/ubuntu/fulfil-reports.lock npx -y tsx scripts/live-pack.ts
// Exit 0 on a proved pack, 1 on any failure (the
// message names it), 2 where the pre-flight guard
// found real work pending.

import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium, type Page } from "playwright";

import {
  extractGiftToken,
  extractViewUrl,
  formatDiscardLine,
  isIntentResponseUrl,
  isPackBuyerEmail,
  orderRefFromIntentResponse,
  toLoopback,
  unknownPackRefs,
  type DiscardKind,
  type DiscardStatus,
} from "../lib/live-pack-records";
import { getPaymentsRouter } from "../lib/server/payments";

import { deleteR2Object } from "./fulfilment-health-check";

function loadEnvLocal() {
  for (const name of [".env.local", ".env"]) {
    const path = join(process.cwd(), name);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (match && process.env[match[1]] === undefined) {
        process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
      }
    }
  }
}

const PREFIX = "live-pack";
const APP = "http://127.0.0.1:3000";
// The buyer: the one address on the server's
// TEST_BUYER_EMAILS allowlist (verified 14 Dec
// 2026), so the order runs in the Stripe test lane.
const BUYER_EMAIL = "aldrinpinto_atp2003@yahoo.com";
// The claimant: a non-routable address on purpose —
// the gift confirmation email is sent by the app
// itself, so it must go nowhere; the pack reads the
// confirm link from the live gift_tokens row.
const CLAIMANT_EMAIL = "livepack-claimant@example.invalid";
const BIRKDALE_PC = "CM3 2JT";
const BIRKDALE_HOME = "19%7C%7CBIRKDALE+RISE";
const EXETER_PC = "E16 1GN";
const EXETER_HOME = "6%7C%7CEXETER+ROAD";
const SUGGEST_MAX_MS = 2000;
const CHECK_MAX_MS = 60000;

interface CapturedMail {
  kind: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  attachmentFileName?: string;
}

function fail(message: string): Error {
  return new Error(`${PREFIX}: FAILED: ${message}`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadEnvLocal();
  void argv;

  const runId = `livepack-${Date.now()}`;
  // BUG-509: the cleanup sweep's window opens here —
  // any test order/claim for the pack's own emails
  // standing from this moment is this run's to remove,
  // recorded or not.
  const runStartedAt = new Date();
  console.log(`${PREFIX}: run ref=${runId}`);

  // The discard registry, printed as the run goes:
  // every record created, then removed — or leftover.
  // The daily wrapper greps these lines into
  // ~/workspace/qa-cmnh/live-pack-discards.log.
  const record = (kind: DiscardKind, ref: string, detail: string, status: DiscardStatus) => {
    console.log(formatDiscardLine({ kind, ref, detail, status }));
  };

  // The capture listener FIRST, and the seam pointed
  // at it before the worker (and its mailers) exist:
  // getReportMailer / getNoticeMailer / getOwnerMailer
  // read REPORT_MAILER_CAPTURE_URL when the service is
  // built, so the order here is the whole test-safe
  // delivery choice. One listener serves all three
  // mailers — each POST carries its own kind.
  const captured: CapturedMail[] = [];
  const listener: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedMail);
      } catch {
        captured.push({ kind: "unparsable", to: "", subject: "", text: "", html: "" });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    listener.once("error", rejectListen);
    listener.listen(0, "127.0.0.1", () => resolveListen());
  });
  const capturePort = (listener.address() as { port: number }).port;
  process.env.REPORT_MAILER_CAPTURE_URL = `http://127.0.0.1:${capturePort}/capture`;
  console.log(`${PREFIX}: mail captured on loopback (port ${capturePort}), nothing sent`);

  const { getDbPool } = await import("../lib/server/db");
  const { createDbFulfilmentClaimStore } = await import("../lib/server/fulfilment");
  const { getFulfilmentService } = await import("../lib/server/fulfilment-worker");
  const { createDbDeliveryStore } = await import("../lib/server/report-deliveries");
  const { getReportPdfStore } = await import("../lib/server/report-storage");

  const pool = getDbPool();
  const claims = createDbFulfilmentClaimStore(pool);
  const deliveries = createDbDeliveryStore(pool);
  const pdfStore = getReportPdfStore();

  // Everything this run creates, for cleanup. A
  // failed run must not leave a test order waiting
  // for the minute cron to fulfil.
  const created = {
    paidRef: null as string | null,
    giftedRef: null as string | null,
    giftToken: null as string | null,
    paidDeliveryId: null as string | null,
    giftedDeliveryId: null as string | null,
    paidPdfKey: null as string | null,
    giftedPdfKey: null as string | null,
    intentId: null as string | null,
  };
  const cleanupProblems: string[] = [];
  let code = 0;

  // BUG-509: an order ref is recorded the moment it
  // is known — from the checkout answer, before any
  // success-page navigation — never only after
  // waitForURL. Recording is idempotent: the URL read
  // after navigation is a fallback, not a second
  // registry entry.
  const recordedRefs = new Set<string>();
  const recordOrderRef = (leg: "paid" | "gifted", ref: string, detail: string): void => {
    if (leg === "paid" && !created.paidRef) created.paidRef = ref;
    if (leg === "gifted" && !created.giftedRef) created.giftedRef = ref;
    if (recordedRefs.has(ref)) return;
    recordedRefs.add(ref);
    record("order", ref, detail, "created");
    console.log(`${PREFIX}: ${leg} order ${ref} recorded for cleanup`);
  };
  // Checkout answers still being read when a leg
  // throws: cleanup waits for these before sweeping,
  // so a ref in flight is never missed.
  const pendingRefReads: Promise<void>[] = [];
  const sweepRefs: string[] = [];
  const sweepDeliveries: { id: string; pdfKey: string; ref: string }[] = [];
  const sweepGiftTokens: string[] = [];
  let currentLeg: "paid" | "gifted" | null = null;
  // The sweep runs only where the pack actually
  // started its legs: a refused run created nothing,
  // and must adopt nothing.
  let packStarted = false;
  const watchCheckoutAnswers = (page: Page): void => {
    page.on("response", (response) => {
      if (response.request().method() !== "POST") return;
      if (!isIntentResponseUrl(response.url()) || !response.ok()) return;
      const leg = currentLeg;
      if (!leg) return;
      pendingRefReads.push(
        response
          .json()
          .then((body: unknown) => {
            const found = orderRefFromIntentResponse(body);
            if (found)
              recordOrderRef(
                leg,
                found.ref,
                leg === "paid"
                  ? `paid test order, buyer ${BUYER_EMAIL}`
                  : `gifted order, claimant ${CLAIMANT_EMAIL}`,
              );
          })
          .catch(() => undefined),
      );
    });
  };

  const cleanup = async (): Promise<void> => {
    // BUG-509: adopt anything this run created but
    // never recorded — a timeout between order
    // creation and every recording point must not
    // orphan a test order for the minute cron. The
    // sweep is narrow by construction: test orders
    // only, the pack's own two emails only, created
    // since this run started only.
    await Promise.allSettled(pendingRefReads);
    if (packStarted)
      try {
        const standing = await pool.query(
          `SELECT ref FROM orders
          WHERE test_order = true AND email = ANY($1) AND created_at >= $2
         UNION
         SELECT ref FROM fulfilment_claims
          WHERE test_order = true AND email = ANY($1) AND claimed_at >= $2`,
          [[BUYER_EMAIL, CLAIMANT_EMAIL], runStartedAt],
        );
        const unknown = unknownPackRefs(standing.rows as { ref: string }[], [
          created.paidRef,
          created.giftedRef,
        ]);
        for (const ref of unknown) {
          console.log(
            `${PREFIX}: cleanup sweep found unrecorded test order ${ref} — adopting it for removal`,
          );
          record("order", ref, "test order found by the cleanup sweep (BUG-509)", "created");
          recordedRefs.add(ref);
          if (!created.paidRef) created.paidRef = ref;
          else if (!created.giftedRef) created.giftedRef = ref;
          else sweepRefs.push(ref);
          // Its delivery and stored PDF, where the
          // worker got that far, and its gift token /
          // payment events ride along below.
          const delivery = await pool.query(
            `SELECT d.id, d.pdf_key FROM report_deliveries d
             JOIN orders o ON o.delivery_id = d.id WHERE o.ref = $1`,
            [ref],
          );
          const row = delivery.rows[0] as { id: string; pdf_key: string } | undefined;
          if (row) {
            sweepDeliveries.push({ id: row.id, pdfKey: row.pdf_key, ref });
          }
          const gifts = await pool.query(`SELECT token FROM gift_tokens WHERE order_ref = $1`, [
            ref,
          ]);
          for (const gift of gifts.rows as { token: string }[]) sweepGiftTokens.push(gift.token);
          if (!created.intentId) created.intentId = ref;
        }
      } catch (error) {
        cleanupProblems.push(
          `cleanup sweep: ${error instanceof Error ? error.message : "sweep failed"}`,
        );
      }
    const removePdf = async (key: string | null, label: string) => {
      if (!key) return;
      const r2Configured =
        process.env.REPORT_PDF_R2_ENDPOINT &&
        process.env.REPORT_PDF_R2_BUCKET &&
        process.env.REPORT_PDF_R2_ACCESS_KEY_ID &&
        process.env.REPORT_PDF_R2_SECRET_ACCESS_KEY;
      try {
        if (r2Configured) {
          await deleteR2Object(
            {
              endpoint: process.env.REPORT_PDF_R2_ENDPOINT as string,
              bucket: process.env.REPORT_PDF_R2_BUCKET as string,
              accessKeyId: process.env.REPORT_PDF_R2_ACCESS_KEY_ID as string,
              secretAccessKey: process.env.REPORT_PDF_R2_SECRET_ACCESS_KEY as string,
            },
            key,
          );
        }
        record("pdf", key, `${label} stored PDF`, "removed");
      } catch (error) {
        cleanupProblems.push(
          `stored PDF ${key}: ${error instanceof Error ? error.message : "R2 delete failed"}`,
        );
        record("pdf", key, `${label} stored PDF`, "leftover");
      }
    };
    const removeRows = async (
      sql: string,
      params: unknown[],
      kind: DiscardKind,
      ref: string,
      detail: string,
    ) => {
      try {
        await pool.query(sql, params);
        record(kind, ref, detail, "removed");
      } catch (error) {
        cleanupProblems.push(
          `${detail} ${ref}: ${error instanceof Error ? error.message : "delete failed"}`,
        );
        record(kind, ref, detail, "leftover");
      }
    };
    await removePdf(created.paidPdfKey, "paid");
    await removePdf(created.giftedPdfKey, "gifted");
    for (const swept of sweepDeliveries) await removePdf(swept.pdfKey, `swept ${swept.ref}`);
    if (created.paidDeliveryId)
      await removeRows(
        `DELETE FROM report_deliveries WHERE id = $1`,
        [created.paidDeliveryId],
        "delivery",
        created.paidDeliveryId,
        "paid delivery",
      );
    if (created.giftedDeliveryId)
      await removeRows(
        `DELETE FROM report_deliveries WHERE id = $1`,
        [created.giftedDeliveryId],
        "delivery",
        created.giftedDeliveryId,
        "gifted delivery",
      );
    for (const swept of sweepDeliveries)
      await removeRows(
        `DELETE FROM report_deliveries WHERE id = $1`,
        [swept.id],
        "delivery",
        swept.id,
        `swept delivery for order ${swept.ref}`,
      );
    for (const ref of [created.paidRef, created.giftedRef, ...sweepRefs]) {
      if (!ref) continue;
      await removeRows(
        `DELETE FROM fulfilment_claims WHERE ref = $1`,
        [ref],
        "claim",
        ref,
        "fulfilment claim",
      );
      await removeRows(
        `DELETE FROM order_delivery_log WHERE order_ref = $1`,
        [ref],
        "order",
        ref,
        "delivery-log rows",
      );
      await removeRows(`DELETE FROM orders WHERE ref = $1`, [ref], "order", ref, "order");
    }
    if (created.intentId)
      await removeRows(
        `DELETE FROM payment_events WHERE intent_id = $1`,
        [created.intentId],
        "payment-event",
        created.intentId,
        "webhook events",
      );
    if (created.giftToken)
      await removeRows(
        `DELETE FROM gift_tokens WHERE token = $1`,
        [created.giftToken],
        "gift",
        created.giftToken,
        "gift token",
      );
    for (const token of sweepGiftTokens) {
      if (token === created.giftToken) continue;
      await removeRows(
        `DELETE FROM gift_tokens WHERE token = $1`,
        [token],
        "gift",
        token,
        "gift token found by the cleanup sweep",
      );
    }
    // Payment events for swept orders (the paid ref
    // is its own intent id); the known paid order's
    // events went with created.intentId above.
    for (const ref of sweepRefs)
      await removeRows(
        `DELETE FROM payment_events WHERE intent_id = $1`,
        [ref],
        "payment-event",
        ref,
        "webhook events for swept order",
      );
  };

  // The browser's search leg: type, suggestions,
  // pick a home, the check completes. Picks need no
  // robot check — the typed submit does, and the
  // widget never completes headless (see the header).
  const searchLeg = async (page: Page): Promise<{ suggestMs: number; checkMs: number }> => {
    await page.goto(`${APP}/`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.locator("input[name=postcode]").click();
    const started = Date.now();
    await page.keyboard.type(BIRKDALE_PC, { delay: 80 });
    const pick = page
      .locator(
        '[role="option"], [role="listbox"] a, [role="listbox"] button, .suggest a, .suggest button',
      )
      .filter({ hasText: "Birkdale Rise" })
      .first();
    await pick.waitFor({ timeout: 15000 });
    const suggestMs = Date.now() - started;
    await pick.click();
    await page.waitForURL((u) => u.pathname !== "/", { timeout: 30000 });
    await page.getByText("Your check is ready").first().waitFor({ timeout: 120000 });
    return { suggestMs, checkMs: Date.now() - started };
  };

  // The sandbox card, in the PaymentElement's own
  // iframes. Each field lives in its own frame, and
  // the frames' inputs render a beat after the frame
  // elements land — so the fill polls until all three
  // fields are found (or 30 seconds pass), instead
  // of reading the frames once, too early.
  // Placeholders name the fields.
  const fillStripeCard = async (page: Page): Promise<void> => {
    const fields: Array<{ match: RegExp; value: string; name: string }> = [
      { match: /1234/, value: "4242 4242 4242 4242", name: "card number" },
      { match: /MM/, value: "12/34", name: "expiry" },
      { match: /CVC/, value: "123", name: "CVC" },
    ];
    const deadline = Date.now() + 30000;
    let seenFrames = 0;
    let seenInputs = 0;
    while (Date.now() < deadline) {
      const filled = new Set<string>();
      seenFrames = 0;
      seenInputs = 0;
      for (const frame of page.frames()) {
        if (!frame.url().includes("stripe")) continue;
        seenFrames++;
        for (const input of await frame.locator("input").all()) {
          seenInputs++;
          const placeholder = (await input.getAttribute("placeholder").catch(() => null)) ?? "";
          for (const field of fields) {
            if (!filled.has(field.name) && field.match.test(placeholder)) {
              await input.fill(field.value);
              filled.add(field.name);
            }
          }
        }
      }
      if (filled.size === fields.length) return;
      await page.waitForTimeout(500);
    }
    throw fail(
      `Stripe card fields not found after 30s ` +
        `(saw ${seenFrames} Stripe frames, ${seenInputs} inputs): ${fields.map((f) => f.name).join(", ")}`,
    );
  };

  // The webhook creates the claim a few seconds
  // after the browser confirms the payment; poll
  // for it rather than assuming it is there.
  const waitForClaim = async (ref: string, timeoutMs = 120000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { rows } = await pool.query(
        `SELECT ref, kind, status, delivery_id FROM fulfilment_claims WHERE ref = $1`,
        [ref],
      );
      if (rows.length > 0)
        return rows[0] as { ref: string; kind: string; status: string; delivery_id: string | null };
      await new Promise((r) => setTimeout(r, 2000));
    }
    return null;
  };

  // The REAL worker, the cron's own service — no
  // mock, no seam stubbed — then the delivery proof,
  // the health check's way.
  const fulfilAndVerify = async (
    service: ReturnType<typeof getFulfilmentService>,
    ref: string,
    expectedKind: "paid" | "gifted",
    expectedTo: string,
  ): Promise<{ deliveryId: string; pdfKey: string }> => {
    const claim = await waitForClaim(ref);
    if (!claim) throw fail(`no fulfilment claim appeared for order ${ref} (webhook lag?)`);
    const result = await service.runPending(10);
    console.log(
      `${PREFIX}: worker pass processed ${result.processed}, fulfilled ${result.fulfilled}, failed ${result.failed}`,
    );
    const after = await claims.getByRef(ref);
    if (!after) throw fail(`claim ${ref} vanished after the worker pass`);
    if (after.status !== "fulfilled")
      throw fail(
        `claim ${ref} did not fulfil: status=${after.status} attempts=${after.attempts} ` +
          `last_error=${after.lastError ?? "none"}`,
      );
    const deliveryId = after.deliveryId;
    if (!deliveryId) throw fail(`claim ${ref} fulfilled with no delivery_id`);
    const delivery = await deliveries.getById(deliveryId);
    if (!delivery) throw fail(`delivery record ${deliveryId} not found`);
    if (delivery.kind !== expectedKind)
      throw fail(`delivery ${deliveryId} kind=${delivery.kind}, expected ${expectedKind}`);
    const bytes = await pdfStore.get(delivery.pdfKey);
    if (!bytes || bytes.length === 0) throw fail(`stored PDF ${delivery.pdfKey} reads back empty`);
    const magic = Buffer.from(bytes.subarray(0, 5)).toString("ascii");
    if (magic !== "%PDF-")
      throw fail(`stored PDF ${delivery.pdfKey} is not a PDF (magic ${JSON.stringify(magic)})`);
    const mail = captured.filter((m) => m.kind === "delivery" && m.to === expectedTo);
    if (mail.length === 0)
      throw fail(
        `no delivery email was captured for ${expectedTo} — the claim may have been fulfilled ` +
          `outside this run (the minute cron) instead of by this script's worker pass; re-run`,
      );
    console.log(
      `${PREFIX}: ${expectedKind} order ${ref} fulfilled delivery_id=${deliveryId} pdf=${delivery.pdfKey} (${bytes.length} bytes)`,
    );
    return { deliveryId, pdfKey: delivery.pdfKey };
  };

  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    // GATE 1 — the buyer allowlist and the test
    // lane, before any browser work: a payment with
    // a non-allowlisted email runs in the LIVE lane
    // (real money). Refuse, loudly, with the remedy.
    const router = getPaymentsRouter();
    if (!isPackBuyerEmail(BUYER_EMAIL))
      throw fail(
        `buyer ${BUYER_EMAIL} is not on TEST_BUYER_EMAILS — a payment with it would run in the live lane; ` +
          `add the address to TEST_BUYER_EMAILS in the server environment and recreate the container`,
      );
    if (!router.testLaneReady())
      throw fail(
        `the Stripe test lane is not ready (PAYMENT_TEST_API_KEY / PAYMENT_TEST_WEBHOOK_SECRET / ` +
          `PAYMENT_TEST_PUBLISHABLE_KEY) — refusing to pay`,
      );
    console.log(`${PREFIX}: buyer gate clear — test lane ready, buyer allowlisted`);

    // GATE 2 — the pre-flight guard, the health
    // check's own: no real claim waiting, and no
    // order with a notice pending for the pass's
    // sweep — a pack run must never do real work.
    const pendingReal = await pool.query(
      `SELECT ref FROM fulfilment_claims WHERE status = 'claimed' AND test_order = false`,
    );
    const pendingFailures = await pool.query(
      `SELECT o.ref FROM orders o
          JOIN fulfilment_claims c ON c.ref = o.ref
         WHERE o.failure_notice_sent_at IS NULL AND c.status = 'failed'`,
    );
    const pendingSaleAlerts = await pool.query(
      `SELECT ref FROM orders
        WHERE kind = 'paid' AND delivery_id IS NOT NULL AND sale_alert_sent_at IS NULL`,
    );
    const blockers = [
      ...pendingReal.rows.map((row) => `real claim waiting: ${(row as { ref: string }).ref}`),
      ...pendingFailures.rows.map(
        (row) => `failure notice pending: ${(row as { ref: string }).ref}`,
      ),
      ...pendingSaleAlerts.rows.map((row) => `sale alert pending: ${(row as { ref: string }).ref}`),
    ];
    if (blockers.length > 0) {
      console.error(
        `${PREFIX}: refusing to run — real work is pending:\n  ${blockers.join("\n  ")}`,
      );
      code = 2;
    } else {
      console.log(`${PREFIX}: pre-flight guard clear — no real claim or notice pending`);

      packStarted = true;
      const service = getFulfilmentService();
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      watchCheckoutAnswers(page);

      // LEG 1 — landing search, timed.
      const { suggestMs, checkMs } = await searchLeg(page);
      console.log(
        `${PREFIX}: search suggest=${suggestMs}ms (max ${SUGGEST_MAX_MS}ms) check=${checkMs}ms (max ${CHECK_MAX_MS}ms)`,
      );
      if (suggestMs > SUGGEST_MAX_MS)
        throw fail(`landing search suggest ${suggestMs}ms over the ${SUGGEST_MAX_MS}ms line`);
      if (checkMs > CHECK_MAX_MS)
        throw fail(`golden-home check ${checkMs}ms over the ${CHECK_MAX_MS}ms line`);

      // LEG 2 — the paid report, sandbox card.
      await page.goto(`${APP}/report?postcode=${BIRKDALE_PC}&home=${BIRKDALE_HOME}`, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await page.locator("#payment-email").fill(BUYER_EMAIL);
      await page.locator("#payment-consent").check();
      currentLeg = "paid";
      // The start click (Screen C's Pay button) creates
      // the intent and mounts the card element; the
      // form's submit button confirms once the card is
      // filled. The two are different buttons — the
      // first in DOM order is not always the start.
      await page.getByRole("button", { name: /Pay £/ }).first().click();
      await fillStripeCard(page);
      await page.locator("form button[type=submit].report-payment__pay").click();
      await page.waitForURL("**/report/success?order=**", { timeout: 60000 });
      const paidRef = new URL(page.url()).searchParams.get("order") ?? created.paidRef;
      if (!paidRef) throw fail("paid report landed on the success page with no order ref");
      // Already recorded from the checkout answer
      // (BUG-509); this call is the fallback and
      // records nothing twice.
      recordOrderRef("paid", paidRef, `paid test order, buyer ${BUYER_EMAIL}`);
      const orderRow = await pool.query(`SELECT provider_ref FROM orders WHERE ref = $1`, [
        paidRef,
      ]);
      // The order's own ref IS its PaymentIntent id
      // (pi_...); provider_ref stands beside it and is
      // null where the ref already names the payment.
      created.intentId =
        (orderRow.rows[0] as { provider_ref: string | null } | undefined)?.provider_ref ?? paidRef;
      record("payment-event", created.intentId, `webhook events for order ${paidRef}`, "created");
      console.log(`${PREFIX}: paid order ${paidRef} placed (sandbox card, test lane)`);

      const paid = await fulfilAndVerify(service, paidRef, "paid", BUYER_EMAIL);
      created.paidDeliveryId = paid.deliveryId;
      created.paidPdfKey = paid.pdfKey;
      record("claim", paidRef, "paid fulfilment claim", "created");
      record("delivery", paid.deliveryId, `paid delivery for order ${paidRef}`, "created");
      record("pdf", paid.pdfKey, `paid stored PDF for order ${paidRef}`, "created");
      const saleAlert = captured.filter((m) => m.kind === "sale-alert");
      if (saleAlert.length === 0) throw fail("no sale alert was captured for the paid test order");
      console.log(`${PREFIX}: sale alert captured (not sent)`);

      const paidMail = captured.filter((m) => m.kind === "delivery" && m.to === BUYER_EMAIL)[0];
      const giftToken = paidMail ? extractGiftToken(`${paidMail.text}\n${paidMail.html}`) : null;
      if (!giftToken) throw fail("the paid delivery email carries no gift link");
      created.giftToken = giftToken;
      record("gift", giftToken, `gift issued by order ${paidRef}`, "created");
      const paidViewUrl = paidMail ? extractViewUrl(`${paidMail.text}\n${paidMail.html}`) : null;
      if (!paidViewUrl) throw fail("the paid delivery email carries no view link");

      // LEG 3 — the gift, claimed by confirmation.
      await page.goto(toLoopback(`${APP}/gift/${giftToken}`), {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await page
        .getByRole("heading", { name: "You've been given a free home check" })
        .waitFor({ timeout: 30000 });
      await page.getByLabel("Your email address").fill(CLAIMANT_EMAIL);
      await page.getByRole("button", { name: "Claim my free report" }).click();
      await page.getByRole("heading", { name: "You're nearly there" }).waitFor({ timeout: 30000 });
      const pending = await pool.query(`SELECT pending_token FROM gift_tokens WHERE token = $1`, [
        giftToken,
      ]);
      const pendingToken = (pending.rows[0] as { pending_token: string | null } | undefined)
        ?.pending_token;
      if (!pendingToken)
        throw fail(`gift ${giftToken} recorded no confirmation token after the claim`);
      await page.goto(toLoopback(`${APP}/gift/${giftToken}/confirm/${pendingToken}`), {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await page
        .getByRole("heading", { name: "Your free report is claimed" })
        .waitFor({ timeout: 30000 });
      console.log(`${PREFIX}: gift ${giftToken} claimed by ${CLAIMANT_EMAIL}`);

      // LEG 4 — the free report on the claimed gift.
      await page.goto(`${APP}/report?postcode=${EXETER_PC}&home=${EXETER_HOME}`, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      await page.locator(".report-payment__gift-pill").waitFor({ timeout: 30000 });
      await expectText(page, "Your full report is free");
      await page.locator("#payment-consent").check();
      currentLeg = "gifted";
      // The gift has no card element: this one click
      // claims the gifted fulfilment and lands on the
      // success page.
      await page.getByRole("button", { name: "Get my free report" }).click();
      await page.waitForURL("**/report/success?order=**", { timeout: 60000 });
      const giftedRef = new URL(page.url()).searchParams.get("order") ?? created.giftedRef;
      if (!giftedRef) throw fail("gifted report landed on the success page with no order ref");
      recordOrderRef("gifted", giftedRef, `gifted order, claimant ${CLAIMANT_EMAIL}`);
      console.log(`${PREFIX}: gifted order ${giftedRef} placed on gift ${giftToken}`);

      const gifted = await fulfilAndVerify(service, giftedRef, "gifted", CLAIMANT_EMAIL);
      created.giftedDeliveryId = gifted.deliveryId;
      created.giftedPdfKey = gifted.pdfKey;
      record("claim", giftedRef, "gifted fulfilment claim", "created");
      record("delivery", gifted.deliveryId, `gifted delivery for order ${giftedRef}`, "created");
      record("pdf", gifted.pdfKey, `gifted stored PDF for order ${giftedRef}`, "created");
      const giftedMail = captured.filter(
        (m) => m.kind === "delivery" && m.to === CLAIMANT_EMAIL,
      )[0];
      if (!giftedMail) throw fail("no gifted delivery email was captured");
      if (extractGiftToken(`${giftedMail.text}\n${giftedMail.html}`))
        throw fail("the gifted delivery email carries a gift link — gifted reports carry none");
      const giftedViewUrl = extractViewUrl(`${giftedMail.text}\n${giftedMail.html}`);
      if (!giftedViewUrl) throw fail("the gifted delivery email carries no view link");

      // LEG 5 — both reports open through their
      // delivery links and render. The markers are
      // visible headings: the report's own title (the
      // home address) and the "The short version"
      // section. (The "Detailed Report" brand line is
      // print-only — matching on it waits forever,
      // because it never becomes visible on screen.)
      for (const [label, viewUrl, address] of [
        ["paid", paidViewUrl, "19 Birkdale Rise"],
        ["gifted", giftedViewUrl, "6 Exeter Road"],
      ] as const) {
        await page.goto(toLoopback(viewUrl), {
          waitUntil: "domcontentloaded",
          timeout: 30000,
        });
        await page.getByRole("heading", { name: address }).first().waitFor({ timeout: 30000 });
        await page.getByRole("heading", { name: "The short version" }).waitFor({ timeout: 30000 });
        console.log(`${PREFIX}: ${label} report opens through its delivery link`);
      }

      console.log(
        `${PREFIX}: OK — search suggest=${suggestMs}ms check=${checkMs}ms paid=${paidRef} gifted=${giftedRef} gift=${giftToken}`,
      );
    }
  } finally {
    await cleanup();
    if (browser) await browser.close().catch(() => undefined);
    listener.close();
    if (cleanupProblems.length > 0) {
      console.error(
        `${PREFIX}: cleanup incomplete — leftovers to remove by hand:\n  ${cleanupProblems.join("\n  ")}`,
      );
    }
    await pool.end().catch(() => undefined);
  }
  if (code === 0 && cleanupProblems.length > 0) code = 1;
  return code;
}

async function expectText(page: Page, text: string): Promise<void> {
  const found = await page
    .getByText(text)
    .first()
    .waitFor({ timeout: 30000 })
    .then(
      () => true,
      () => false,
    );
  if (!found) throw fail(`expected text not on the page: ${JSON.stringify(text)}`);
}

// Executed directly (a hand run on the host, a cron
// line, a timer) the module runs its pack; imported
// (a test, a tool) it does nothing at all —
// scripts/fulfil-reports.ts's BUG-107 entry shape.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(
        `${PREFIX}: ${error instanceof Error ? error.message : "the live pack failed"}`,
      );
      process.exit(1);
    },
  );
}
