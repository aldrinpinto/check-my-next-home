import { describe, expect, it } from "vitest";
import { phiVersionDate } from "../loaders/canary.mjs";

// The PHI version-to-edition mapping (Dec 2026 refresh audit,
// item 3): the refresh gate compares the probe's published
// inventory version against the filed edition as a date — the
// first of the version month. Pure, so it is tested offline.

describe("phiVersionDate", () => {
  it("maps the live version to the first of its month", () => {
    expect(phiVersionDate("Sept_26")).toBe("2026-09-01");
    expect(phiVersionDate("Sep_26")).toBe("2026-09-01");
    expect(phiVersionDate("Mar_25")).toBe("2025-03-01");
    expect(phiVersionDate("Dec_24")).toBe("2024-12-01");
    expect(phiVersionDate("Jan_27")).toBe("2027-01-01");
  });

  it("fails on an unparseable version, rather than guessing a date", () => {
    expect(() => phiVersionDate("2026-09")).toThrow('unparseable PHI version "2026-09"');
    expect(() => phiVersionDate(null)).toThrow('unparseable PHI version "null"');
    expect(() => phiVersionDate("Foo_26")).toThrow('unparseable PHI version "Foo_26"');
  });
});
