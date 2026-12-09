// BUG-450: the flood beyond-2mi walk is guarded — a
// cold check can never sit in the beyond path for tens
// of seconds (the surface-water 5-mile step alone cost
// 48.3 s at CA9 3AH, 2,555 candidates, single-threaded
// geography work; the 10/20/40-mile steps are unmeasured
// and larger). The guard is twofold: a candidate cap per
// step, counted by a cheap geometry-only query before
// the step runs, and a wall-clock budget for the walk
// in total. Either one breaking the walk serves exactly
// as a walk that found nothing — nearestBeyond stays
// null, and the absence line stands alone (it never
// claims a wider radius was searched).
//
// Fail-before: on the pristine code both tests fail —
// the walk runs all four steps (five DISTINCT ON reads
// against this fake, the 2-mile read plus 5/10/20/40)
// because no count and no budget exist. The real 48 s
// is wall-clock geography on the live tables; these
// tests prove the guard's logic deterministically —
// that no step runs past the cap, and no step starts
// past the budget — which is what bounds the walk.
import { describe, expect, it, vi } from "vitest";
import { BEYOND_BUDGET_MS, BEYOND_CANDIDATE_CAP, createFloodSource } from "../lib/flood";

// The filed source names are local to the flood tests
// (lib/flood.ts does not export them); the values are
// the filed ones, as in tests/flood.test.ts.
const ROFRS_SOURCE = "Environment Agency — Risk of Flooding from Rivers and Sea";

function makeDb(options: {
  beyondCandidates: number;
  onDistinctOn?: () => void;
  distinctOnCalls: { count: number };
  beyondCountCalls: { count: number };
}) {
  return {
    async query(text: string) {
      if (text.includes("LIMIT 1"))
        return { rows: [{ source_name: ROFRS_SOURCE, source_date: "2026-11-03" }] };
      if (text.includes("count(*)") && text.includes("ST_DWithin")) {
        options.beyondCountCalls.count += 1;
        return { rows: [{ n: options.beyondCandidates }] };
      }
      if (text.includes("count(*)")) return { rows: [{ n: 249019 }] };
      if (text.includes("ST_Covers")) return { rows: [] };
      if (text.includes("DISTINCT ON")) {
        options.distinctOnCalls.count += 1;
        options.onDistinctOn?.();
        // Nothing within 2 miles, and nothing beyond —
        // the walk would run every step unguarded.
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
}

describe("BUG-450 — the beyond-2mi walk is guarded", () => {
  it("stops before the first step when its candidates exceed the cap (CA9's 2,555)", async () => {
    // CA9 3AH's surface-water 5-mile step held 2,555
    // candidates — ten times the cap — and cost 48.3 s.
    expect(BEYOND_CANDIDATE_CAP).toBeLessThan(2555);
    const distinctOnCalls = { count: 0 };
    const beyondCountCalls = { count: 0 };
    const dbSource = createFloodSource(
      makeDb({ beyondCandidates: 2555, distinctOnCalls, beyondCountCalls }),
    );
    const result = await dbSource.layerFacts("rofrs", 54.9, -3.0);
    expect(result.nearestWithin).toEqual([]);
    expect(result.nearestBeyond).toBeNull();
    // The guard counted once, then broke — no beyond
    // step ran at all, so the only geography read is
    // the 2-mile one.
    expect(beyondCountCalls.count).toBe(1);
    expect(distinctOnCalls.count).toBe(1);
  });

  it("stops starting steps once the walk's budget is spent, even when candidates are few", async () => {
    // A sparse area where every step holds few
    // candidates but each step is slow: the budget, not
    // the cap, must stop the walk. The fake clock
    // advances 6 s per geography read — past the 5 s
    // budget after the first beyond step.
    expect(BEYOND_BUDGET_MS).toBe(5_000);
    let fakeNow = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const distinctOnCalls = { count: 0 };
      const beyondCountCalls = { count: 0 };
      const dbSource = createFloodSource(
        makeDb({
          beyondCandidates: 12,
          distinctOnCalls,
          beyondCountCalls,
          onDistinctOn: () => {
            fakeNow += 6_000;
          },
        }),
      );
      const result = await dbSource.layerFacts("rofrs", 54.9, -3.0);
      expect(result.nearestWithin).toEqual([]);
      expect(result.nearestBeyond).toBeNull();
      // The 2-mile read, then the 5-mile step — the
      // 10-mile step never starts, because by then the
      // walk is 6 s old against a 5 s budget.
      expect(distinctOnCalls.count).toBe(2);
      expect(beyondCountCalls.count).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
