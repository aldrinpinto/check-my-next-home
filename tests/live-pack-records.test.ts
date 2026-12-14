import { describe, expect, it } from "vitest";

import {
  extractGiftToken,
  extractViewUrl,
  formatDiscardLine,
  isPackBuyerEmail,
  toLoopback,
} from "../lib/live-pack-records";

// The live pack's record helpers (scripts/live-pack.ts):
// the discard-registry line, the captured-email link
// reads, the loopback rewrite for followed links, and
// the buyer-allowlist gate. Pure functions, so the pack
// script itself stays thin and these are pinned here
// instead of only inside a server run.
describe("live-pack records", () => {
  it("formats a discard line with the registry shape", () => {
    const line = formatDiscardLine({
      kind: "order",
      ref: "livepack-123",
      detail: "paid test order, buyer aldrinpinto_atp2003@yahoo.com",
      status: "created",
      at: new Date("2026-12-14T22:00:00.000Z"),
    });
    expect(line).toContain("2026-12-14T22:00:00Z");
    expect(line).toContain("2026-12-15T03:30:00 IST");
    expect(line).toContain("kind=order");
    expect(line).toContain("ref=livepack-123");
    expect(line).toContain("status=created");
  });

  it("reads the gift token out of a captured delivery email", () => {
    const body =
      "Your gift link: https://play.checkmynexthome.co.uk/gift/F072lr3nX3EUJ_FH1x-ZQEQBcv_1pLYS — pass it on.";
    expect(extractGiftToken(body)).toBe("F072lr3nX3EUJ_FH1x-ZQEQBcv_1pLYS");
  });

  it("reads no gift token where the email carries none", () => {
    expect(extractGiftToken("Your report is ready. View it online.")).toBeNull();
  });

  it("reads the report-view link out of a captured delivery email", () => {
    const body =
      "View your report online: https://play.checkmynexthome.co.uk/report/view?token=abc.def.ghi";
    expect(extractViewUrl(body)).toBe(
      "https://play.checkmynexthome.co.uk/report/view?token=abc.def.ghi",
    );
  });

  it("reads no view link where the email carries none", () => {
    expect(extractViewUrl("Your report is ready.")).toBeNull();
  });

  it("rewrites a public play link onto the loopback app for the pack browser", () => {
    expect(
      toLoopback("https://play.checkmynexthome.co.uk/gift/F072lr3nX3EUJ_FH1x-ZQEQBcv_1pLYS"),
    ).toBe("http://127.0.0.1:3000/gift/F072lr3nX3EUJ_FH1x-ZQEQBcv_1pLYS");
    expect(toLoopback("https://play.checkmynexthome.co.uk/report/view?token=abc.def.ghi")).toBe(
      "http://127.0.0.1:3000/report/view?token=abc.def.ghi",
    );
  });

  it("leaves a loopback link alone", () => {
    expect(toLoopback("http://127.0.0.1:3000/gift/abc")).toBe("http://127.0.0.1:3000/gift/abc");
  });

  it("the buyer gate: an allowlisted email passes, any other fails", () => {
    const env = { TEST_BUYER_EMAILS: "aldrinpinto_atp2003@yahoo.com" };
    expect(isPackBuyerEmail("aldrinpinto_atp2003@yahoo.com", env)).toBe(true);
    expect(isPackBuyerEmail("checkmynexthome@gmail.com", env)).toBe(false);
    expect(isPackBuyerEmail("someone@example.com", env)).toBe(false);
  });

  it("the buyer gate: a +tag variant of an allowlisted email still passes (BUG-267)", () => {
    const env = { TEST_BUYER_EMAILS: "aldrinpinto_atp2003@yahoo.com" };
    expect(isPackBuyerEmail("aldrinpinto_atp2003+livepack@yahoo.com", env)).toBe(true);
  });

  it("the buyer gate: no allowlist at all fails closed", () => {
    expect(isPackBuyerEmail("aldrinpinto_atp2003@yahoo.com", {})).toBe(false);
  });
});
