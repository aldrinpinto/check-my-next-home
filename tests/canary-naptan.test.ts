import { afterEach, describe, expect, it, vi } from "vitest";
import { probeNaptan } from "../loaders/canary.mjs";

// NaPTAN canary probe (plan step M5.5). The probe pulls one
// small ATCO area (571, Cardiff) and asserts the header still
// carries every consumed column and the row count sits in band.
// Freshness (BUG-476, founder decision 11 Dec 2026): the probe
// fails ONLY when upstream publishes edits we have not loaded —
// the newest edit must not move past NAPTAN_FILED_NEWEST
// (2026-10-06, the newest edit in the filed set of 381,659
// stops, pulled 2026-11-23). Upstream staleness is not a defect
// in the filed set.

const HEADER =
  "ATCOCode,CommonName,Longitude,Latitude,Easting,Northing,StopType,Status,ModificationDateTime";

function areaCsv(newestEdit: string, rows = 1800) {
  const lines = [HEADER];
  for (let i = 0; i < rows; i += 1) {
    lines.push(`5710A${i},Test Stop ${i},-3.1,51.5,310000,170000,BUS,ACT,${newestEdit}T00:00:00`);
  }
  return lines.join("\n");
}

function stubArea(newestEdit: string, rows = 1800) {
  vi.stubGlobal("fetch", async () => ({
    ok: true,
    status: 200,
    text: async () => areaCsv(newestEdit, rows),
  }));
}

describe("probeNaptan — the wired probe, network stubbed", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the filed newest edit passes with a note recording the date", async () => {
    stubArea("2026-10-06");
    const outcome = await probeNaptan();
    expect(outcome.logLine).toContain("newest edit 2026-10-06");
    expect(outcome.logLine).toContain("filed set current to 2026-10-06");
  });

  it("an older newest edit still passes — nothing newer exists to load", async () => {
    stubArea("2026-09-01");
    const outcome = await probeNaptan();
    expect(outcome.logLine).toContain("newest edit 2026-09-01");
  });

  it("a newer upstream edit fails — a real miss we have not loaded", async () => {
    stubArea("2026-11-15");
    await expect(probeNaptan()).rejects.toThrow("newer than the filed set (2026-10-06)");
  });

  it("an unreadable newest edit still fails", async () => {
    stubArea("");
    await expect(probeNaptan()).rejects.toThrow("the newest NaPTAN edit in area 571 is unreadable");
  });
});
