// The report delivery service (plan step M8.6, Key
// K16) — the one service that runs the safe download
// link flow end to end, over the step's seams:
//
//   deliverReport()       — write the delivery record,
//                           issue the Check Together
//                           gift on a PAID delivery
//                           (exactly one; never on a
//                           free or gifted delivery —
//                           D21's named tests), mint the
//                           signed link and send the
//                           delivery email.
//   reissueDownloadLink() — the expired page's form:
//                           verify the presented link,
//                           read its delivery, apply
//                           lib/download.ts's decision,
//                           and on a match mint a FRESH
//                           link (the old one is
//                           untouched — it dies on its
//                           own seventh day) and send
//                           the re-issue email, which
//                           never carries a gift block.
//
// THE M9 WIRING POINT, named plainly: this step builds
// the machinery, the pages and the templates — nothing
// in the live app calls deliverReport yet. At M9, the
// payment webhook's confirmed-payment path calls
// deliverReport exactly once per fulfilled order (kind
// "paid", with the order's ref), the free launch
// window's fulfilment calls it with kind "free", and
// the gift-redemption delivery (M9.6, alongside
// gifts.ts's markRedeemed) with kind "gifted" — in
// each case with the stored PDF's key and file name
// from lib/server/report-pdf.ts's generation, and the
// request's public origin (lib/server/public-url.ts)
// so the emailed links point at the host the buyer
// used. The success page's on-screen report (the plan's
// M8.6 scope note) is M9's surface to wire beside the
// same call. Until then getReportDeliveryService()
// stands ready and uncalled, exactly as M8.4's PDF
// machinery stood before its trigger existed.
//
// Failure discipline: the seams answer values, never
// throws, for expected failures (the mailers), and a
// backend failure throws (the stores) — a delivery
// whose email failed to send is still a delivery (the
// buyer can always re-issue; the report never
// expires), so deliverReport returns the mail result
// for M9's caller to log and act on rather than
// un-delivering anything.

import {
  decideReissue,
  deliveryEmail,
  downloadPath,
  reissueEmail,
  type DeliveryKind,
  type DeliveryRecord,
} from "../download";
import { giftClaimPath, normaliseEmail } from "../gift";
import { reportViewRoute } from "../report";
import { getDbPool } from "./db";
import { getDownloadSigner, type DownloadSigner } from "./download-links";
import { createDbFulfilmentClaimStore } from "./fulfilment";
import { createDbGiftStore, type GiftStore } from "./gifts";
import { createDbDeliveryStore, type DeliveryStore } from "./report-deliveries";
import { getReportMailer, type ReportMailResult, type ReportMailer } from "./report-mailer";

export interface ReportDeliveryDeps {
  deliveries: DeliveryStore;
  gifts: GiftStore;
  mailer: ReportMailer;
  signer: DownloadSigner;
  // BUG-324: the claim lookup, read-only and narrow —
  // the re-send and re-issue paths build the on-screen
  // view's link from the delivery's order, and the
  // claim is where that order's postcode and home
  // key live. Only getByRef is needed, so fakes stay
  // one method; production passes the full claim
  // store, whose claims carry both fields.
  claims: {
    getByRef(ref: string): Promise<{ postcode: string; homeKey: string | null } | null>;
  };
}

export interface DeliverReportInput {
  email: string;
  kind: DeliveryKind;
  // The stored PDF (lib/server/report-storage.ts), by
  // the key and file name generation gave it.
  pdfKey: string;
  fileName: string;
  homeTitle: string;
  homeAddressLine: string;
  orderRef?: string | null;
  // BUG-324: the identity the on-screen view's link
  // is built over — the claim's postcode and home
  // key, threaded in by the fulfilment service that
  // holds the claim. Absent on older callers, and the
  // email then carries the download link alone.
  postcode?: string;
  homeKey?: string | null;
  // The test-data label, inherited from the claim the
  // delivery fulfils (migration 0053): the delivery
  // and any gift it issues carry the claim's tag.
  isTest?: boolean;
  // The public origin the emailed links are built on
  // (lib/server/public-url.ts's publicOriginOf).
  origin: string;
  now?: Date;
}

export interface DeliverReportOutcome {
  delivery: DeliveryRecord;
  downloadUrl: string;
  // BUG-324: the on-screen view's link, over the same
  // token as the download — null where the identity
  // was unknown.
  viewUrl: string | null;
  mail: ReportMailResult;
}

export type ReissueOutcome =
  // The presented link was never genuine: the caller
  // serves the error page, and no other answer exists.
  | { kind: "invalid" }
  // The request has been answered. `sent` says whether
  // a fresh link actually went out (the entered address
  // was the delivery's own and the mailer sent it) —
  // the route's on-screen answer is the uniform sent
  // page either way, so this distinction never reaches
  // the visitor; it is the caller's log line.
  | { kind: "answered"; sent: boolean };

export interface ReportDeliveryService {
  deliverReport(input: DeliverReportInput): Promise<DeliverReportOutcome>;
  reissueDownloadLink(input: {
    token: string;
    email: string;
    origin: string;
    now?: Date;
  }): Promise<ReissueOutcome>;
  // Send a standing delivery's email again (M9.7, gap
  // 5 — the buyer re-send behind the success surface):
  // the SAME delivery email as the first send — same
  // home, same gift offer where the delivery carries
  // one — to the address the delivery stands under.
  // The signed link is re-minted over the SAME
  // delivery id (the token is a signature, not a stored
  // record — the store gains nothing), no new delivery
  // is recorded and no new gift issued: the one gift
  // this delivery carries rides again, exactly as it
  // stood. Answers null where no such delivery stands;
  // the mailer's own answer otherwise. Distinct from
  // reissueDownloadLink by design: re-issue answers an
  // EXPIRED link with a fresh token and the re-issue
  // email, entered from the download page; this answers
  // an email that never arrived, from the order's own
  // success surface, keyed by the order.
  // A WITHDRAWN delivery (M9.8 — its order was
  // refunded in full) answers null like a missing one:
  // no re-send may resurrect what the refund closed.
  // M9.10's owner resend inherits this refusal — it
  // runs over this same service.
  resendDeliveryEmail(input: {
    deliveryId: string;
    origin: string;
    now?: Date;
  }): Promise<ReportMailResult | null>;
}

// BUG-324: the on-screen view's link, built over the
// same freshly minted token as the download link —
// null where the identity is unknown, and the email
// then carries the download link alone. The token
// carries the delivery id and its seven days; the
// identity rides in the URL's own postcode and home
// key, which the view route's gate verifies the
// token against.
function viewUrlFor(
  origin: string,
  postcode: string | null | undefined,
  homeKey: string | null | undefined,
  token: string,
): string | null {
  if (!postcode) return null;
  return `${origin}${reportViewRoute(postcode, homeKey ?? null, token)}`;
}

// BUG-324: the identity behind a delivery's order —
// read through the claim store, fail-soft: no order,
// no claim, or an unreadable shelf means no view
// link, never a broken one.
async function identityForOrderRef(
  claims: ReportDeliveryDeps["claims"],
  orderRef: string | null | undefined,
): Promise<{ postcode: string; homeKey: string | null } | null> {
  if (!orderRef) return null;
  const claim = await claims.getByRef(orderRef).catch(() => null);
  if (!claim) return null;
  return { postcode: claim.postcode, homeKey: claim.homeKey };
}

export function createReportDeliveryService(deps: ReportDeliveryDeps): ReportDeliveryService {
  return {
    async deliverReport(input) {
      const now = input.now ?? new Date();
      // D21: the gift is issued on a PAID delivery
      // alone, exactly once, at delivery — a free
      // window delivery and a gifted delivery issue
      // nothing, and their emails carry no gift block.
      const gift =
        input.kind === "paid"
          ? await deps.gifts.issue({
              buyerEmail: input.email,
              orderRef: input.orderRef ?? null,
              isTest: input.isTest,
              now,
            })
          : null;
      const delivery = await deps.deliveries.record({
        email: input.email,
        kind: input.kind,
        pdfKey: input.pdfKey,
        fileName: input.fileName,
        homeTitle: input.homeTitle,
        homeAddressLine: input.homeAddressLine,
        gift,
        orderRef: input.orderRef ?? null,
        isTest: input.isTest,
        now,
      });
      const { token } = deps.signer.mint(delivery.id, now);
      const downloadUrl = `${input.origin}${downloadPath(token)}`;
      const viewUrl = viewUrlFor(input.origin, input.postcode, input.homeKey, token);
      const email = deliveryEmail({
        homeTitle: delivery.homeTitle,
        homeAddressLine: delivery.homeAddressLine,
        downloadUrl,
        viewUrl,
        giftClaimUrl: gift ? `${input.origin}${giftClaimPath(gift.token)}` : null,
        // BUG-337: the receipt rides the delivery email
        // for a PAID delivery — the order reference
        // alone, "Order Number: <id>" with nothing
        // after it (founder ruling, 13 Dec 2026).
        // Free and gifted deliveries paid nothing and
        // carry none.
        receipt:
          input.kind === "paid" && delivery.orderRef ? { orderRef: delivery.orderRef } : null,
      });
      const mail = await deps.mailer.sendDeliveryEmail({ to: delivery.email, email });
      return { delivery, downloadUrl, viewUrl, mail };
    },

    async reissueDownloadLink(input) {
      const now = input.now ?? new Date();
      const verification = deps.signer.verify(input.token, now);
      if (verification.kind === "invalid") return { kind: "invalid" };
      const delivery = await deps.deliveries.getById(verification.deliveryId);
      if (decideReissue(delivery, normaliseEmail(input.email)) !== "send" || !delivery) {
        return { kind: "answered", sent: false };
      }
      // A fresh token over the same delivery: the old
      // link is not revoked, shortened or extended — it
      // dies on its own seventh day, and this one starts
      // its own seven days now. The report behind both
      // never expires, so a delivery of any age can be
      // re-issued, any number of times.
      const { token } = deps.signer.mint(delivery.id, now);
      const identity = await identityForOrderRef(deps.claims, delivery.orderRef);
      const email = reissueEmail({
        homeTitle: delivery.homeTitle,
        homeAddressLine: delivery.homeAddressLine,
        downloadUrl: `${input.origin}${downloadPath(token)}`,
        viewUrl: viewUrlFor(input.origin, identity?.postcode, identity?.homeKey, token),
      });
      const mail = await deps.mailer.sendReissueEmail({ to: delivery.email, email });
      return { kind: "answered", sent: mail.sent };
    },

    async resendDeliveryEmail(input) {
      const now = input.now ?? new Date();
      const delivery = await deps.deliveries.getById(input.deliveryId);
      if (!delivery) return null;
      // The withdrawn standing (M9.8): a refunded
      // order's delivery is never re-sent.
      if (delivery.withdrawnAt) return null;
      const { token } = deps.signer.mint(delivery.id, now);
      const identity = await identityForOrderRef(deps.claims, delivery.orderRef);
      const email = deliveryEmail({
        homeTitle: delivery.homeTitle,
        homeAddressLine: delivery.homeAddressLine,
        downloadUrl: `${input.origin}${downloadPath(token)}`,
        viewUrl: viewUrlFor(input.origin, identity?.postcode, identity?.homeKey, token),
        giftClaimUrl: delivery.giftToken
          ? `${input.origin}${giftClaimPath(delivery.giftToken)}`
          : null,
        // BUG-337: a re-sent delivery email repeats the
        // paid receipt, exactly as the first send does.
        receipt:
          delivery.kind === "paid" && delivery.orderRef ? { orderRef: delivery.orderRef } : null,
      });
      return deps.mailer.sendDeliveryEmail({ to: delivery.email, email });
    },
  };
}

// The environment's service: the database stores, the
// environment's mailer, and K16's signer. Without the
// signing secret there is no service — no link can be
// minted or verified — and the factory answers null,
// which the routes read as "every link is
// not-recognised" and M9 will read as not-configured.
export function getReportDeliveryService(): ReportDeliveryService | null {
  const signer = getDownloadSigner();
  if (!signer) return null;
  const pool = getDbPool();
  return createReportDeliveryService({
    deliveries: createDbDeliveryStore(pool),
    gifts: createDbGiftStore(pool),
    mailer: getReportMailer(),
    signer,
    claims: createDbFulfilmentClaimStore(pool),
  });
}
