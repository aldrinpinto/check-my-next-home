import { afterEach, describe, expect, it, vi } from "vitest";
import { probeDefraPcm } from "../loaders/canary.mjs";

// Defra PCM canary probe (plan step M5.9). The probe HEADs the
// three filed-vintage (2024) CSVs at the Defra datastore and
// watches for the next vintage's CSVs. KNOWN SKIP (BUG-476,
// founder decision 11 Dec 2026): Defra's datastore returns
// HTTP 403 for the filed-vintage files (access changed 5–11 Dec
// 2026), so a 403 is a skip, never a monthly false alarm
// (Ofcom precedent) — re-check when PCM 2025 is published,
// expected mid-2027. The filed PCM 2024 set stands.

const head = (status: number) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => "2000000" },
});

describe("probeDefraPcm — the wired probe, network stubbed", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a 403 on a filed-vintage file is a known skip, not a failure", async () => {
    vi.stubGlobal("fetch", async () => head(403));
    const outcome = await probeDefraPcm();
    expect(outcome.skipped).toContain("known skip");
    expect(outcome.skipped).toContain("BUG-476");
    expect(outcome.skipped).toContain("PCM 2025");
  });

  it("present filed files and no next vintage is a clean pass", async () => {
    vi.stubGlobal("fetch", async (input: unknown) => {
      const url = String(input);
      if (url.includes("mapno22025.csv")) return head(404);
      return head(200);
    });
    const outcome = await probeDefraPcm();
    expect(outcome.skipped).toBeUndefined();
    expect(outcome.warning).toBeUndefined();
    expect(outcome.logLine).toContain("PCM 2024 files present");
    expect(outcome.logLine).toContain("no 2025 CSVs yet");
  });

  it("a non-403 failure on a filed file still throws", async () => {
    vi.stubGlobal("fetch", async () => head(404));
    await expect(probeDefraPcm()).rejects.toThrow("HTTP 404 for mapno22024.csv");
  });

  it("the next vintage landing is the operator warning, not a failure", async () => {
    vi.stubGlobal("fetch", async () => head(200));
    const outcome = await probeDefraPcm();
    expect(outcome.warning).toBe(true);
    expect(outcome.logLine).toContain("2025 CSVs have landed");
  });
});
