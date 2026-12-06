// The report price as a setting (founder, 6 Dec 2026): the
// price reads REPORT_PRICE_PENCE from the environment (the
// NEXT_PUBLIC_ copy is the build-time inline for the browser),
// defaults to 499 (£4.99), and 0 means free through the
// launch-window door — never a £0 payment.
//
// These tests re-import the modules with a stubbed environment
// (vi.resetModules + dynamic import), because the price is
// resolved once at module load. The static imports at the top
// cover the default environment the suite runs under.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REPORT_IS_FREE, REPORT_PRICE_LABEL, REPORT_PRICE_PENCE } from "../lib/site";
import {
  effectiveReportDoorState,
  REPORT_DOOR_HOLDING_STATE_LINE,
  REPORT_DOOR_WINDOW_STATE_LINE,
} from "../lib/report-door";
import type { PaymentsRouter, StripeClientSlice } from "../lib/server/payments";

const CONSENT = { ticked: true, timestamp: "2026-11-22T00:40:00.000Z" };

// Re-import lib/site with a stubbed environment: the price is
// resolved at module load, so the stubs must be in place
// before the import, and the registry must be reset first.
async function loadSiteWith(pricePence?: string, nextPublic?: string) {
  vi.resetModules();
  vi.unstubAllEnvs();
  if (pricePence !== undefined) vi.stubEnv("REPORT_PRICE_PENCE", pricePence);
  if (nextPublic !== undefined) vi.stubEnv("NEXT_PUBLIC_REPORT_PRICE_PENCE", nextPublic);
  return import("../lib/site");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("report price — the default", () => {
  it("stays £4.99 (499p) when no price is set", () => {
    expect(REPORT_PRICE_PENCE).toBe(499);
    expect(REPORT_PRICE_LABEL).toBe("£4.99");
    expect(REPORT_IS_FREE).toBe(false);
  });
});

describe("report price — derivation from the setting", () => {
  it("derives the label from the pence value", async () => {
    const site = await loadSiteWith("299");
    expect(site.REPORT_PRICE_PENCE).toBe(299);
    expect(site.REPORT_PRICE_LABEL).toBe("£2.99");
    expect(site.REPORT_IS_FREE).toBe(false);
  });

  it("reads the NEXT_PUBLIC_ copy when the runtime value is absent", async () => {
    const site = await loadSiteWith(undefined, "1499");
    expect(site.REPORT_PRICE_PENCE).toBe(1499);
    expect(site.REPORT_PRICE_LABEL).toBe("£14.99");
  });

  it("prefers the runtime value when both are set — the charge is never stale", async () => {
    const site = await loadSiteWith("299", "399");
    expect(site.REPORT_PRICE_PENCE).toBe(299);
    expect(site.REPORT_PRICE_LABEL).toBe("£2.99");
  });

  it("treats zero as free, never as £0.00 to charge", async () => {
    const site = await loadSiteWith("0");
    expect(site.REPORT_PRICE_PENCE).toBe(0);
    expect(site.REPORT_PRICE_LABEL).toBe("£0.00");
    expect(site.REPORT_IS_FREE).toBe(true);
  });
});

describe("report price — invalid values fall back to 499", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it.each(["abc", "-5", "100001", "49.5"])(
    "falls back to 499 with a warning for %s",
    async (value) => {
      const site = await loadSiteWith(value);
      expect(site.REPORT_PRICE_PENCE).toBe(499);
      expect(site.REPORT_PRICE_LABEL).toBe("£4.99");
      expect(console.warn).toHaveBeenCalled();
    },
  );

  it("treats a blank value as unset — no warning, 499", async () => {
    const site = await loadSiteWith("");
    expect(site.REPORT_PRICE_PENCE).toBe(499);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("report price — zero is free through the window door", () => {
  it("serves England and Wales free (window) when the door is paid and the price is 0", async () => {
    await loadSiteWith("0");
    const door = await import("../lib/report-door");
    expect(door.effectiveReportDoorState("england", "paid")).toBe("window");
    expect(door.effectiveReportDoorState("wales", "paid")).toBe("window");
  });

  it("holding stays holding at a zero price — free does not open a door not on sale", async () => {
    await loadSiteWith("0");
    const door = await import("../lib/report-door");
    expect(door.effectiveReportDoorState("england", "holding")).toBe("holding");
  });

  it("Scotland and Northern Ireland stay free whatever the price", async () => {
    await loadSiteWith("0");
    const door = await import("../lib/report-door");
    expect(door.effectiveReportDoorState("scotland", "paid")).toBe("window");
    expect(door.effectiveReportDoorState("northern-ireland", "paid")).toBe("window");
  });

  it("no state line ever reads £0.00 at a zero price", async () => {
    await loadSiteWith("0");
    const door = await import("../lib/report-door");
    expect(door.REPORT_DOOR_WINDOW_STATE_LINE).toContain("free during the launch window");
    expect(door.REPORT_DOOR_WINDOW_STATE_LINE).not.toContain("£0.00");
    expect(door.REPORT_DOOR_WINDOW_STATE_LINE).not.toContain("normal price");
    expect(door.REPORT_DOOR_HOLDING_STATE_LINE).toContain("It will be free");
    expect(door.REPORT_DOOR_HOLDING_STATE_LINE).not.toContain("£0.00");
  });

  it("at the 499 default the state lines read exactly as before", () => {
    expect(REPORT_DOOR_WINDOW_STATE_LINE).toBe(
      "The detailed report is free during the launch window. Its normal price is £4.99 — one payment — and the free check stays free in full.",
    );
    expect(REPORT_DOOR_HOLDING_STATE_LINE).toBe(
      "The detailed report is coming in the next stage. It will cost £4.99, and the free check stays free in full.",
    );
    expect(effectiveReportDoorState("england", "paid")).toBe("paid");
  });
});

describe("report price — no £0 payment is ever created", () => {
  it("the payment seam refuses a free report — no intent is created", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("REPORT_PRICE_PENCE", "0");
    // Fresh imports: the price is resolved at module load, so
    // the seam, the router and the fake must all be read
    // after the stub is in place.
    const { startReportPayment } = await import("../lib/server/payment-intent");
    const { createFakePayments, createPaymentsRouter } = await import("../lib/server/payments");
    const fake = createFakePayments();
    const router: PaymentsRouter = createPaymentsRouter({
      live: { payments: fake, webhookConfigured: true, publishableKey: "pk_default" },
      test: null,
      testEmails: [],
    });
    const result = await startReportPayment(
      {
        payments: router,
        resolve: async () => ({
          postcode: "CM3 2JT",
          homeKey: "19||BIRKDALE RISE",
          nation: "england" as const,
        }),
      },
      {
        postcode: "CM3 2JT",
        homeKey: "19||BIRKDALE RISE",
        email: "buyer@example.co.uk",
        consent: CONSENT,
      },
    );
    expect(result).toEqual({ ok: false, reason: "free-report" });
    expect(fake.created).toEqual([]);
  });

  it("the live translator refuses before calling the provider", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("REPORT_PRICE_PENCE", "0");
    const { createStripePayments } = await import("../lib/server/payments");
    const created: Record<string, unknown>[] = [];
    const client: StripeClientSlice = {
      paymentIntents: {
        async create(params) {
          created.push(params);
          return {
            id: "pi_stub_1",
            client_secret: "secret_stub_1",
            status: "requires_confirmation",
          };
        },
        async retrieve(id) {
          return { id, status: "succeeded" };
        },
      },
      webhooks: {
        constructEvent() {
          throw new Error("the stub never verifies");
        },
      },
    };
    const payments = createStripePayments({
      apiKey: "sk_test_never_used",
      webhookSecret: "whsec_never_used",
      client,
    });
    const result = await payments.createReportIntent({
      email: "buyer@example.co.uk",
      postcode: "CM3 2JT",
      homeKey: "19||BIRKDALE RISE",
      consent: CONSENT,
    });
    expect(result).toEqual({ ok: false, reason: "free-report" });
    expect(created).toEqual([]);
  });
});
