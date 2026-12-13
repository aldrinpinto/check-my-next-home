import { describe, expect, it } from "vitest";

import {
  adminGiftCounts,
  adminGlance,
  adminTestCounts,
  EMPTY_COUNTING,
  type AdminSlice,
} from "../lib/admin";
import type { DeliveryRecord } from "../lib/download";
import type { GiftRecord } from "../lib/gift";
import { createMemoryGiftStore } from "../lib/server/gifts";
import { createMemoryOrderStore } from "../lib/server/orders";
import {
  createFulfilmentService,
  createMemoryFulfilmentClaimStore,
  type FulfilmentClaim,
} from "../lib/server/fulfilment";
import type { OrderRecord } from "../lib/server/orders";
import { createMemoryDeliveryStore } from "../lib/server/report-deliveries";
import { createReportDeliveryService } from "../lib/server/report-delivery";

// The is_test label (migration 0053): one boolean on the
// small business tables, stamped by the site from its
// own environment — play stamps test on every write,
// live stamps real except an admin test — and inherited
// down the gift chain. The admin counts ignore test
// rows by default, and the test strip shows them.

const NOW = new Date("2026-11-23T12:00:00.000Z");
const AT = (iso: string) => new Date(iso);

async function withEnv(env: string | undefined, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.NEXT_PUBLIC_SITE_ENV;
  try {
    if (env === undefined) delete process.env.NEXT_PUBLIC_SITE_ENV;
    else process.env.NEXT_PUBLIC_SITE_ENV = env;
    await fn();
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_SITE_ENV;
    else process.env.NEXT_PUBLIC_SITE_ENV = previous;
  }
}

describe("is_test — the environment stamp", () => {
  it("play stamps test on every write; live stamps real", async () => {
    const orders = createMemoryOrderStore();
    // A holder object, not a bare variable: TypeScript
    // narrows a bare `let x: T | null = null` to null
    // across a closure assignment, and the expects below
    // would read `never`.
    const play = { record: null as OrderRecord | null };
    const live = { record: null as OrderRecord | null };
    await withEnv("play", async () => {
      play.record = await orders.recordClaim({
        ref: "pi_play",
        kind: "paid",
        email: "buyer@example.co.uk",
        postcode: "CM3 2JT",
        homeKey: "19||BIRKDALE RISE",
        now: NOW,
      });
    });
    await withEnv("production", async () => {
      live.record = await orders.recordClaim({
        ref: "pi_live",
        kind: "paid",
        email: "buyer@example.co.uk",
        postcode: "CM3 2JT",
        homeKey: "19||BIRKDALE RISE",
        now: NOW,
      });
    });
    expect(play.record?.isTest).toBe(true);
    expect(live.record?.isTest).toBe(false);
  });

  it("an explicit label wins over the environment — a live admin test stamps test", async () => {
    const orders = createMemoryOrderStore();
    const held = { record: null as OrderRecord | null };
    await withEnv("production", async () => {
      held.record = await orders.recordClaim({
        ref: "pi_admin_test",
        kind: "paid",
        email: "buyer@example.co.uk",
        postcode: "CM3 2JT",
        homeKey: "19||BIRKDALE RISE",
        isTest: true,
        now: NOW,
      });
    });
    expect(held.record?.isTest).toBe(true);
    // And it is a real payment all the same: the
    // Stripe mode flag is untouched by the label.
    expect(held.record?.testOrder).toBe(false);
  });

  it("an unset environment stamps test, like the play site", async () => {
    const orders = createMemoryOrderStore();
    const held = { record: null as OrderRecord | null };
    await withEnv(undefined, async () => {
      held.record = await orders.recordClaim({
        ref: "pi_unset",
        kind: "paid",
        email: "buyer@example.co.uk",
        postcode: "CM3 2JT",
        homeKey: "19||BIRKDALE RISE",
        now: NOW,
      });
    });
    expect(held.record?.isTest).toBe(true);
  });
});

describe("is_test — the gift chain inherits the label", () => {
  it("a gift from a test delivery is a test gift, and the claimed delivery inherits it", async () => {
    const gifts = createMemoryGiftStore();
    const deliveries = createMemoryDeliveryStore();
    const service = createReportDeliveryService({
      deliveries,
      gifts,
      mailer: {
        sendDeliveryEmail: async () => ({ sent: true }),
        sendReissueEmail: async () => ({ sent: true }),
      },
      signer: {
        mint: () => ({ token: "tok", deliveryId: "d1", expiresAt: NOW }),
        verify: () => ({ kind: "invalid" as const }),
      },
      claims: { getByRef: async () => null },
    });
    const outcome = await service.deliverReport({
      email: "buyer@example.co.uk",
      kind: "paid",
      pdfKey: "reports/pi_1.pdf",
      fileName: "report.pdf",
      homeTitle: "19 Birkdale Rise",
      homeAddressLine: "19 Birkdale Rise, Hatfield Peverel CM3 2JT",
      orderRef: "pi_1",
      origin: "https://play.checkmynexthome.co.uk",
      isTest: true,
      now: NOW,
    });
    expect(outcome.delivery.isTest).toBe(true);
    const gift = outcome.delivery.giftToken
      ? await gifts.getByToken(outcome.delivery.giftToken)
      : null;
    expect(gift?.isTest).toBe(true);

    // The free report claimed from that gift inherits
    // the gift's label through the claim.
    const claims = createMemoryFulfilmentClaimStore();
    const took = await claims.claim({
      ref: "gift_claim_1",
      kind: "gifted",
      email: "friend@example.co.uk",
      postcode: "CM3 2JT",
      homeKey: "19||BIRKDALE RISE",
      giftToken: gift?.token ?? null,
      testOrder: false,
      isTest: gift?.isTest,
      now: NOW,
    });
    expect(took).toBe(true);
    const claim = await claims.getByRef("gift_claim_1");
    expect(claim?.isTest).toBe(true);
  });

  it("the worker passes the claim's label into the delivery", async () => {
    const claims = createMemoryFulfilmentClaimStore();
    await claims.claim({
      ref: "pi_worker",
      kind: "paid",
      email: "buyer@example.co.uk",
      postcode: "CM3 2JT",
      homeKey: "19||BIRKDALE RISE",
      testOrder: false,
      isTest: true,
      now: NOW,
    });
    const delivered: { isTest: boolean }[] = [];
    const service = createFulfilmentService({
      claims,
      resolve: async () => ({}) as never,
      buildPdf: async () => ({
        pdfKey: "reports/pi_worker.pdf",
        fileName: "report.pdf",
        homeTitle: "19 Birkdale Rise",
        homeAddressLine: "19 Birkdale Rise, Hatfield Peverel CM3 2JT",
      }),
      deliver: async (input) => {
        delivered.push({ isTest: input.isTest });
        return {
          delivery: {
            id: "d1",
            email: input.email,
            kind: input.kind,
            pdfKey: input.pdfKey,
            fileName: input.fileName,
            homeTitle: input.homeTitle,
            homeAddressLine: input.homeAddressLine,
            giftToken: null,
            orderRef: input.orderRef,
            isTest: input.isTest,
            createdAt: NOW,
            withdrawnAt: null,
            withdrawnRefundId: null,
          } as DeliveryRecord,
          downloadUrl: "https://play.checkmynexthome.co.uk/download/tok",
          // BUG-324: the stub delivers no view link.
          viewUrl: null,
          mail: { sent: true },
        };
      },
      redeemGift: async () => undefined,
      recordDelivered: () => undefined,
      origin: "https://play.checkmynexthome.co.uk",
    });
    const result = await service.fulfilClaim(
      (await claims.getByRef("pi_worker")) as FulfilmentClaim,
    );
    expect(result.outcome).toBe("fulfilled");
    expect(delivered).toEqual([{ isTest: true }]);
  });
});

function order(overrides: Partial<OrderRecord> = {}): OrderRecord {
  return {
    ref: "pi_1",
    kind: "paid",
    email: "sarah.m@example.co.uk",
    postcode: "CM3 2JT",
    homeKey: "19||BIRKDALE RISE",
    amount: 499,
    currency: "gbp",
    providerRef: null,
    consentTick: true,
    consentTimestamp: "2026-11-23T09:12:00.000Z",
    deliveryId: "d1",
    refundStatus: "none",
    testOrder: false,
    isTest: false,
    saleAlertSentAt: null,
    failureNoticeSentAt: null,
    createdAt: AT("2026-11-23T09:12:00.000Z"),
    updatedAt: AT("2026-11-23T09:12:00.000Z"),
    ...overrides,
  };
}

function claim(overrides: Partial<FulfilmentClaim> = {}): FulfilmentClaim {
  return {
    ref: "pi_1",
    kind: "paid",
    email: "sarah.m@example.co.uk",
    postcode: "CM3 2JT",
    homeKey: "19||BIRKDALE RISE",
    giftToken: null,
    testOrder: false,
    isTest: false,
    status: "fulfilled",
    deliveryId: "d1",
    mailSent: true,
    lastError: null,
    attempts: 1,
    claimedAt: AT("2026-11-23T09:12:00.000Z"),
    fulfilledAt: AT("2026-11-23T09:13:00.000Z"),
    ...overrides,
  };
}

function gift(overrides: Partial<GiftRecord> = {}): GiftRecord {
  return {
    token: "tok_1",
    buyerEmail: "sarah.m@example.co.uk",
    claimantEmail: null,
    status: "issued",
    orderRef: "pi_1",
    isTest: false,
    issuedAt: AT("2026-11-23T09:13:00.000Z"),
    expiresAt: AT("2026-12-23T09:13:00.000Z"),
    claimedAt: null,
    redeemedAt: null,
    voidedAt: null,
    pendingEmail: null,
    pendingToken: null,
    pendingSentAt: null,
    ...overrides,
  };
}

function slice(overrides: Partial<AdminSlice> = {}): AdminSlice {
  return {
    events: {
      pageViews: 0,
      reportPageViews: 0,
      checkStarted: 0,
      checkCompleted: 0,
      checkoutStarted: 0,
      checkoutPaid: 0,
      reportDelivered: 10,
      failedSearches: 0,
    },
    orders: [],
    claims: [],
    deliveries: [],
    paymentEvents: [],
    gifts: [],
    refundsByPayment: new Map(),
    refundedInFull: new Set(),
    giftByOrder: new Map(),
    purchaseTypeByOrder: new Map(),
    counting: EMPTY_COUNTING,
    checksByNationRung: [],
    pageErrors: [],
    ...overrides,
  };
}

const ALL = { range: "d7" as const, kind: "all" as const, testExcluded: true };

describe("is_test — the admin counts ignore test rows by default", () => {
  it("revenue and delivered count the real order only; the test strip counts the test one", () => {
    const data = slice({
      orders: [
        order(),
        order({ ref: "pi_test", isTest: true, testOrder: true, email: "testlane@example.co.uk" }),
      ],
      claims: [claim(), claim({ ref: "pi_test", isTest: true, testOrder: true })],
    });
    const glance = adminGlance({
      current: data,
      previous: null,
      slice: ALL,
      compareNoun: "yesterday",
    });
    const revenue = glance.find((card) => card.label === "Revenue");
    const delivered = glance.find((card) => card.label === "Reports delivered");
    expect(revenue?.value).toBe("£4.99");
    expect(delivered?.value).toBe("1");
    expect(adminTestCounts({ current: data, slice: ALL })).toEqual({
      orders: 1,
      revenue: 499,
      delivered: 1,
      failedPayments: 0,
    });
    // With test included, the real view shows both.
    const included = adminGlance({
      current: data,
      previous: null,
      slice: { ...ALL, testExcluded: false },
      compareNoun: "yesterday",
    });
    expect(included.find((card) => card.label === "Revenue")?.value).toBe("£9.98");
    expect(included.find((card) => card.label === "Reports delivered")?.value).toBe("2");
  });

  it("a live admin test — a real payment, test data — is out of the real counts", () => {
    const data = slice({
      orders: [order({ ref: "pi_admin", testOrder: false, isTest: true })],
      claims: [claim({ ref: "pi_admin", testOrder: false, isTest: true })],
    });
    const glance = adminGlance({
      current: data,
      previous: null,
      slice: ALL,
      compareNoun: "yesterday",
    });
    expect(glance.find((card) => card.label === "Revenue")?.value).toBe("£0.00");
    expect(glance.find((card) => card.label === "Reports delivered")?.value).toBe("0");
    expect(adminTestCounts({ current: data, slice: ALL }).orders).toBe(1);
  });

  it("BUG-349/351: a fully-refunded order is neither revenue nor delivered, and the events never inflate delivered", () => {
    const data = slice({
      orders: [order()],
      claims: [claim()],
      refundedInFull: new Set(["pi_1"]),
    });
    const glance = adminGlance({
      current: data,
      previous: null,
      slice: ALL,
      compareNoun: "yesterday",
    });
    expect(glance.find((card) => card.label === "Revenue")?.value).toBe("£0.00");
    // The events say 10 delivered; the order tables
    // say the one order stands refunded — the tables
    // win, and delivered reads 0, not 10.
    expect(glance.find((card) => card.label === "Reports delivered")?.value).toBe("0");
  });

  it("BUG-353: an orphan gift from a test order is out while test is excluded, via the gift's own label", () => {
    const data = slice({
      gifts: [gift({ token: "tok_orphan", orderRef: "pi_old", isTest: true })],
    });
    expect(adminGiftCounts({ data, slice: ALL, now: NOW })).toEqual({
      issued: 0,
      claimed: 0,
      redeemed: 0,
      expired: 0,
    });
    expect(adminGiftCounts({ data, slice: { ...ALL, testExcluded: false }, now: NOW })).toEqual({
      issued: 1,
      claimed: 0,
      redeemed: 0,
      expired: 0,
    });
  });
});
