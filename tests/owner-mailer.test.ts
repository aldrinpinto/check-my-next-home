import { describe, expect, it, vi } from "vitest";

import { saleAlertEmail } from "../lib/order-emails";
import {
  SALE_ALERT_TO_DEFAULT,
  createCaptureOwnerMailer,
  createResendOwnerMailer,
  createUnconfiguredOwnerMailer,
  getOwnerMailer,
} from "../lib/server/owner-mailer";

// The owner mailer's capture seam (live pack): the
// sale alert and the failure alert post to the
// harness's capture URL where one is set — the same
// seam the report and notice mailers already carry —
// so the daily live pack's paid test order proves its
// alert without a real email reaching the project
// inbox. Without a capture URL the Resend path is
// byte-unchanged. Sending is a value, never a throw,
// in every implementation.
const EMAIL = saleAlertEmail({
  orderedAt: new Date("2026-12-14T22:00:00.000Z"),
  buyerEmail: "aldrinpinto_atp2003@yahoo.com",
  homeAddressLine: "19 Birkdale Rise, Hatfield Peverel CM3 2JT",
  homeTitle: "19 Birkdale Rise",
  orderRef: "livepack-test-ref",
  testOrder: true,
  giftIssued: true,
});

type FetchCall = { url: string; body: Record<string, unknown> };

function recordingFetch(calls: FetchCall[], ok = true): typeof fetch {
  return (async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return { ok, status: ok ? 200 : 500 };
  }) as unknown as typeof fetch;
}

describe("the capture implementation (the live-pack seam)", () => {
  it("posts the sale alert to the capture URL, tagged, without the PDF bytes", async () => {
    const calls: FetchCall[] = [];
    const mailer = createCaptureOwnerMailer({
      captureUrl: "http://127.0.0.1:4199/capture",
      to: SALE_ALERT_TO_DEFAULT,
      fetchImpl: recordingFetch(calls),
    });
    await expect(
      mailer.sendSaleAlert({
        email: EMAIL,
        attachment: { fileName: "report.pdf", bytes: new Uint8Array([37, 80, 68, 70]) },
      }),
    ).resolves.toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("http://127.0.0.1:4199/capture");
    expect(call.body.kind).toBe("sale-alert");
    expect(call.body.to).toBe(SALE_ALERT_TO_DEFAULT);
    expect(call.body.subject).toBe(EMAIL.subject);
    expect(call.body.text).toBe(EMAIL.text);
    expect(call.body.html).toBe(EMAIL.html);
    expect(call.body.attachmentFileName).toBe("report.pdf");
    expect(call.body).not.toHaveProperty("content");
  });

  it("a failed capture is a value, never a throw — for both alerts", async () => {
    const mailer = createCaptureOwnerMailer({
      captureUrl: "http://127.0.0.1:4199/capture",
      to: SALE_ALERT_TO_DEFAULT,
      fetchImpl: recordingFetch([], false),
    });
    await expect(
      mailer.sendSaleAlert({
        email: EMAIL,
        attachment: { fileName: "report.pdf", bytes: new Uint8Array() },
      }),
    ).resolves.toEqual({ sent: false, reason: "capture-500" });
    await expect(mailer.sendFailureAlert({ email: EMAIL })).resolves.toEqual({
      sent: false,
      reason: "capture-500",
    });
  });
});

describe("the factory's environment selection", () => {
  it("a set capture URL wins over Resend", async () => {
    const calls: FetchCall[] = [];
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("REPORT_MAILER_CAPTURE_URL", "http://127.0.0.1:4199/capture");
    vi.stubGlobal("fetch", recordingFetch(calls));
    try {
      const mailer = getOwnerMailer();
      await expect(
        mailer.sendSaleAlert({
          email: EMAIL,
          attachment: { fileName: "report.pdf", bytes: new Uint8Array() },
        }),
      ).resolves.toEqual({ sent: true });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe("http://127.0.0.1:4199/capture");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("without a capture URL the Resend path stands (to the project inbox)", async () => {
    const calls: FetchCall[] = [];
    const mailer = createResendOwnerMailer({
      apiKey: "re_test_key",
      from: "Check My Next Home <contact@checkmynexthome.co.uk>",
      to: SALE_ALERT_TO_DEFAULT,
      fetchImpl: recordingFetch(calls),
    });
    await expect(
      mailer.sendSaleAlert({
        email: EMAIL,
        attachment: { fileName: "report.pdf", bytes: new Uint8Array([1, 2, 3]) },
      }),
    ).resolves.toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.body.to).toBe(SALE_ALERT_TO_DEFAULT);
  });

  it("no API key answers not-configured", async () => {
    const mailer = createUnconfiguredOwnerMailer();
    await expect(
      mailer.sendSaleAlert({
        email: EMAIL,
        attachment: { fileName: "report.pdf", bytes: new Uint8Array() },
      }),
    ).resolves.toEqual({ sent: false, reason: "not-configured" });
  });
});
