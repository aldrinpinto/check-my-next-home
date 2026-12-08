// The fulfilment worker's production wiring (plan step
// M9.6) — the ONE place the worker's heavy machinery is
// assembled: the database claim store, the door's
// resolution ladder, the twin's rendering path
// (checkReport → buildReportView → storeReportPdf) and
// M8.6's delivery service.
//
// This module lives apart from lib/server/fulfilment.ts
// on purpose: it imports lib/server/report-pdf.ts,
// which composes with react-dom/server — banned from
// the web route graph, as the build itself enforces.
// The routes import only the claim stores, the webhook
// processing and the seam factories from fulfilment.ts;
// this wiring is imported solely by
// scripts/fulfil-reports.ts, the worker's runner, which
// runs outside the app entirely (ruling R2).

import type { AddressResolution } from "../address";
import { buildReportView, type ReportView } from "../report";
import { SITE_URL } from "../site";
import { getDbPool } from "./db";
import {
  createDbFulfilmentClaimStore,
  createFulfilmentService,
  type FulfilmentClaim,
} from "./fulfilment";
import { createDbGiftStore } from "./gifts";
import { recordJourneyEvent } from "./journey-events";
import { getOrderNotices } from "./order-notices";
import { createDbRefundStore, createRefundProcessing } from "./refunds";
import { createDbDeliveryStore } from "./report-deliveries";
import { chromium, type Browser } from "@playwright/test";
import { getReportDeliveryService } from "./report-delivery";
import { storeReportPdf } from "./report-pdf";
import { checkReport, resolutionForRoute } from "./serve";

// The door's own resolution ladder, shared with the
// payment seam: a key the directory no longer holds
// falls back to the postcode's form, never a guessed
// home.
async function resolveForFulfilment(
  postcode: string,
  homeKey: string | null,
): Promise<AddressResolution | null> {
  let resolution = await resolutionForRoute(postcode, homeKey).catch(() => null);
  if (!resolution && homeKey) {
    resolution = await resolutionForRoute(postcode, null).catch(() => null);
  }
  if (!resolution || (resolution.rung !== 1 && resolution.rung !== 2)) return null;
  return resolution;
}

// Compose and store one report for a claim — the twin's
// own path, exactly as the tests pin storeReportPdf.
// The browser is the pass's warm Chromium (BUG-181),
// handed in by the service wiring below; absent, the
// PDF launches its own, as before.
async function buildPdfForClaim(
  resolution: AddressResolution,
  claim: FulfilmentClaim,
  browser?: Browser,
): Promise<{ pdfKey: string; fileName: string; homeTitle: string; homeAddressLine: string }> {
  const bundles = await checkReport(resolution);
  const view: ReportView = buildReportView({ resolution, ...bundles, now: new Date() });
  const stored = await storeReportPdf(view, claim.postcode, claim.homeKey, undefined, browser);
  if (!stored.stored) throw new Error(`pdf-not-stored: ${stored.reason ?? "unknown"}`);
  return {
    pdfKey: stored.key,
    fileName: stored.fileName,
    homeTitle: view.masthead.title,
    homeAddressLine: view.masthead.addressLine ?? view.masthead.title,
  };
}

export function getFulfilmentService(): ReturnType<typeof createFulfilmentService> {
  const pool = getDbPool();
  const claims = createDbFulfilmentClaimStore(pool);
  const deliveryService = getReportDeliveryService();
  const gifts = createDbGiftStore(pool);
  const refunds = createDbRefundStore(pool);
  const refundProcessing = createRefundProcessing({
    refunds,
    claims,
    deliveries: createDbDeliveryStore(pool),
    gifts,
  });
  // BUG-181: Chromium stays warm across the pass — it is
  // launched once, on the first PDF, and shared by every
  // claim the pass fulfils (runPending renders its claims
  // one after another, never in parallel). The worker is
  // a one-pass cron process: the browser lives as long as
  // the process, and Playwright reaps it on exit, so
  // there is no close to forget. A launch that fails
  // falls back to a per-PDF launch inside
  // generateReportPdf, so the claim is not lost to the
  // warm-up.
  let warmBrowser: Promise<Browser | null> | null = null;
  const browserForPass = (): Promise<Browser | null> => {
    if (!warmBrowser) warmBrowser = chromium.launch().catch(() => null);
    return warmBrowser;
  };
  return createFulfilmentService({
    claims,
    resolve: resolveForFulfilment,
    buildPdf: async (resolution, claim) =>
      buildPdfForClaim(resolution, claim, (await browserForPass()) ?? undefined),
    deliver: deliveryService ? (input) => deliveryService.deliverReport(input) : null,
    redeemGift: (token, at) => gifts.markRedeemed(token, at),
    // The refund stop (M9.8): a paid claim whose
    // payment stands fully refunded, or a gifted claim
    // whose gift has been voided, is retired as
    // refunded and never delivered.
    stopCheck: async (claim) => {
      if (claim.kind === "paid") {
        return (await refundProcessing.completedFullRefund(claim.ref)) ? "refunded" : null;
      }
      if (claim.kind === "gifted" && claim.giftToken) {
        const gift = await gifts.getByToken(claim.giftToken);
        return gift?.status === "voided" ? "refunded" : null;
      }
      return null;
    },
    recordDelivered: () => {
      void recordJourneyEvent(pool, { event: "report_delivered", routePattern: "/report" });
    },
    // The order notices (M9.10): the order record's
    // delivery entry, the sale alert at fulfilment,
    // the failure pair at terminal failure, and the
    // retry sweep opening each pass. The module's own
    // origin rule is this worker's (APP_ORIGIN, else
    // the site's URL).
    orderNotices: getOrderNotices(),
    origin: process.env.APP_ORIGIN ?? SITE_URL,
  });
}
