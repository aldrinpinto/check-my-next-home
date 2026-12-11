import { describe, expect, it } from "vitest";

import {
  createFakePayments,
  createPaymentsRouter,
  type Payments,
  type PaymentsRouter,
} from "../lib/server/payments";
import { startReportPayment, type PaymentResolver } from "../lib/server/payment-intent";

// BUG-226 (11 Dec 2026) — the intent route's gift
// recognition answered gifted with the FIRST claim's
// reference even where the gift was already spent on
// another home: giftFor finds the claimed gift by
// email only, and the gifted answer came back whether
// or not the claim actually took. The fix: only answer
// gifted where the gifted claim actually stands FOR
// THIS home — a claim spent on another home falls
// through to normal payment instead.

const HOME_A: PaymentResolver = async () => ({
  postcode: "CM3 2JT",
  homeKey: "19||BIRKDALE RISE",
  nation: "england",
});

const HOME_B: PaymentResolver = async () => ({
  postcode: "E16 1GN",
  homeKey: "6||EXETER ROAD",
  nation: "england",
});

const CONSENT = { ticked: true, timestamp: "2026-11-22T00:40:00.000Z" };
const GIFT_EMAIL = "friend@example.co.uk";

function routerFor(live: Payments): PaymentsRouter {
  return createPaymentsRouter({
    live: { payments: live, webhookConfigured: true, publishableKey: "pk_default" },
    test: null,
    testEmails: [],
  });
}

// The claim standing for home A, in the shape the
// seam reads from the claim store (getByRef).
function standingClaimForA(status: "claimed" | "fulfilled" | "failed") {
  return {
    postcode: "CM3 2JT",
    homeKey: "19||BIRKDALE RISE",
    status,
  };
}

describe("BUG-226 — a gift already spent on another home", () => {
  it("starting payment on a second home with the same email pays normally — no gifted answer, no first ref", async () => {
    const fake = createFakePayments();
    let retakeCalled = false;
    const result = await startReportPayment(
      {
        payments: routerFor(fake),
        resolve: HOME_B,
        giftFor: async (email) => (email === GIFT_EMAIL ? { token: "gift-tok" } : null),
        // The claim already stands for home A (claim()
        // answers false — single-use, already taken).
        claimGifted: async () => false,
        standingGiftedClaim: async () => standingClaimForA("claimed"),
        reclaimFailedGifted: async () => {
          retakeCalled = true;
          return true;
        },
      },
      { postcode: "E16 1GN", email: GIFT_EMAIL, consent: CONSENT },
    );
    // A normal payment intent for home B — not gifted,
    // and never the first claim's reference.
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("gifted");
    if (!result.ok || "gifted" in result) return;
    expect(result.intentId).toBeTruthy();
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.postcode).toBe("E16 1GN");
    expect(fake.created[0]?.homeKey).toBe("6||EXETER ROAD");
    expect(retakeCalled).toBe(false);
  });

  it("a gift already delivered for another home also pays normally on the second home", async () => {
    const fake = createFakePayments();
    const result = await startReportPayment(
      {
        payments: routerFor(fake),
        resolve: HOME_B,
        giftFor: async (email) => (email === GIFT_EMAIL ? { token: "gift-tok" } : null),
        claimGifted: async () => false,
        standingGiftedClaim: async () => standingClaimForA("fulfilled"),
        reclaimFailedGifted: async () => {
          throw new Error("must not be called");
        },
      },
      { postcode: "E16 1GN", email: GIFT_EMAIL, consent: CONSENT },
    );
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("gifted");
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.postcode).toBe("E16 1GN");
  });

  it("the first-home gift still works — the claim takes, no payment is created", async () => {
    const fake = createFakePayments();
    const result = await startReportPayment(
      {
        payments: routerFor(fake),
        resolve: HOME_A,
        giftFor: async (email) => (email === GIFT_EMAIL ? { token: "gift-tok" } : null),
        claimGifted: async () => true,
        standingGiftedClaim: async () => {
          throw new Error("must not be read — the claim took");
        },
        reclaimFailedGifted: async () => {
          throw new Error("must not be called");
        },
      },
      { postcode: "CM3 2JT", email: GIFT_EMAIL, consent: CONSENT },
    );
    expect(result).toEqual({ ok: true, gifted: true, ref: "gift-tok" });
    expect(fake.created).toHaveLength(0);
  });

  it("a buyer returning to their own home whose claim stands claimed still gets the gifted answer", async () => {
    const fake = createFakePayments();
    let retakeCalled = false;
    const result = await startReportPayment(
      {
        payments: routerFor(fake),
        resolve: HOME_A,
        giftFor: async (email) => (email === GIFT_EMAIL ? { token: "gift-tok" } : null),
        claimGifted: async () => false,
        standingGiftedClaim: async () => standingClaimForA("claimed"),
        reclaimFailedGifted: async () => {
          retakeCalled = true;
          return true;
        },
      },
      { postcode: "CM3 2JT", email: GIFT_EMAIL, consent: CONSENT },
    );
    expect(result).toEqual({ ok: true, gifted: true, ref: "gift-tok" });
    expect(fake.created).toHaveLength(0);
    expect(retakeCalled).toBe(false);
  });

  it("a returning gift buyer whose claim stands FAILED for this home retakes it — the worker retries (R3)", async () => {
    const fake = createFakePayments();
    const reclaimed: string[] = [];
    const result = await startReportPayment(
      {
        payments: routerFor(fake),
        resolve: HOME_A,
        giftFor: async () => ({ token: "gift-tok" }),
        claimGifted: async () => false,
        standingGiftedClaim: async () => standingClaimForA("failed"),
        reclaimFailedGifted: async (ref) => {
          reclaimed.push(ref);
          return true;
        },
      },
      { postcode: "CM3 2JT", email: GIFT_EMAIL, consent: CONSENT },
    );
    expect(result).toEqual({ ok: true, gifted: true, ref: "gift-tok" });
    expect(reclaimed).toEqual(["gift-tok"]);
    expect(fake.created).toHaveLength(0);
  });

  it("a FAILED claim for another home is NOT retaken from the second home — it pays normally", async () => {
    const fake = createFakePayments();
    let retakeCalled = false;
    const result = await startReportPayment(
      {
        payments: routerFor(fake),
        resolve: HOME_B,
        giftFor: async () => ({ token: "gift-tok" }),
        claimGifted: async () => false,
        standingGiftedClaim: async () => standingClaimForA("failed"),
        reclaimFailedGifted: async () => {
          retakeCalled = true;
          return true;
        },
      },
      { postcode: "E16 1GN", email: GIFT_EMAIL, consent: CONSENT },
    );
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty("gifted");
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]?.postcode).toBe("E16 1GN");
    // The failed claim for home A stays failed until
    // its buyer returns to home A — it is not retaken
    // from here.
    expect(retakeCalled).toBe(false);
  });
});
