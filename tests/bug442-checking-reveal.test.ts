// @vitest-environment jsdom
import { act, createElement, Suspense, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CheckingScreen from "../components/CheckingScreen";
import ResultsReadyBeacon from "../components/ResultsReadyBeacon";
import { CHECKING_ADVANCE_MS, CHECKING_ROW_MS } from "../lib/journey";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// BUG-442 — the fresh-search checking → results
// transition must show no "Opening your results…"
// intermediate page. The trace (9 Dec 2026, cold
// LU7 0AA rung 2) measured the cause: the checking
// screen flipped ~0.47s before the streamed results
// resolved, because the short-bundle derivation
// behind Results takes ~1.5–2.2s after the last part
// settles — longer than the 600ms advance — so the
// Suspense fallback showed for a few seconds. The
// proof here is behavioural, in jsdom, modelled on
// the BUG-398 test: the part calls settle fast and
// the results resolve slow, and no VISIBLE fallback
// must ever appear.
//
// The results are a suspending component that only
// resolves when the test releases it; the beacon
// inside it is the production one, so the test
// exercises the real gate. The first case FAILS
// before the fix (the old advance flips at 600ms
// into the fallback) and PASSES after it (the
// reveal waits for the beacon). The second case pins
// Sample B (founder ruling, 9 Dec 2026, BUG-452):
// the 15s stick guard is gone — if the results never
// resolve, the screen holds rather than flipping into
// the fallback. The third case pins the error path
// the guard used to cover: a failed Results render
// still releases the screen, because its failure
// branch renders the beacon too
// (app/search/home/page.tsx).
//
// "Visible" matters: the held reveal mounts the
// results hidden behind the screen from the start,
// so the fallback text IS in the document while the
// results are suspended — inside the hidden holder,
// invisible. The assertions below therefore read
// the fallback's visibility (inside a hidden div or
// not), never mere presence in the text.

const FALLBACK_CLASS = ".results-loading";

function partPayload(part: string): unknown {
  if (part === "nearby")
    return {
      schools: { state: "done", line: "Nearest primary 0.4 miles away" },
      health: { state: "done", line: "Nearest GP 0.6 miles away" },
    };
  if (part === "flood") return [];
  if (part === "crime") return { crime: { text: "199 recorded crimes", named: false }, air: null };
  if (part === "area")
    return {
      groups: {
        costs: { state: "done", line: "Council tax band D" },
        history: { state: "done", line: "Last sold £350,000 in 2021" },
      },
    };
  return {};
}

describe("BUG-442 — the fresh-search reveal waits for the results", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const part = url.split("/api/check/")[1]?.split("?")[0] ?? "";
        return { ok: true, json: async () => partPayload(part) };
      }),
    );
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // A fallback counts as shown only when it is NOT
  // inside the hidden holder (BUG-442's held reveal).
  function fallbackVisible(): boolean {
    return [...container.querySelectorAll(FALLBACK_CLASS)].some(
      (element) => element.closest("div[hidden]") === null,
    );
  }

  function renderScreen(postcode: string, results: ReactNode) {
    act(() => {
      root.render(
        // eslint-disable-next-line react/no-children-prop -- createElement's props must carry children for typecheck (React 19 types require it in the props object); the rule's separate-arguments form fails tsc here (the BUG-402 test's same shape).
        createElement(CheckingScreen, {
          postcode,
          homeKey: null,
          heading: "Checking this home",
          eyebrow: { lead: postcode, town: null },
          children: createElement(
            Suspense,
            {
              fallback: createElement(
                "p",
                { className: "results-loading" },
                "Opening your results…",
              ),
            },
            results,
          ),
        }),
      );
    });
  }

  // Settle the four part calls, then run the pacing
  // (five rows) plus the old 600ms advance window. The
  // pacing schedules its next timer from an effect, so
  // each row needs its own advance-and-flush step — one
  // long advance fires only the first timer, because
  // the second is not scheduled until the first step's
  // effect flushes.
  async function runCheckToAdvance() {
    await act(async () => {});
    for (let row = 0; row < 5; row += 1) {
      await act(async () => {
        vi.advanceTimersByTime(CHECKING_ROW_MS);
      });
    }
    await act(async () => {
      vi.advanceTimersByTime(CHECKING_ADVANCE_MS);
    });
  }

  // The checking frame stands while the seal is
  // unrevealed; the seal badge's CHECKED text is in
  // the document from the first paint (an SVG text
  // node, shown by CSS), so presence of the section —
  // not the word — is the frame's test.
  function checkingFrameStands(): boolean {
    return container.querySelector("section.checking") !== null;
  }

  it("no intermediate page while the results are still resolving", async () => {
    let releaseResults!: () => void;
    let resolved = false;
    const resultsPromise = new Promise<void>((resolve) => {
      releaseResults = resolve;
    });
    function SlowResults() {
      if (!resolved) throw resultsPromise;
      return createElement(
        "div",
        null,
        createElement("p", null, "RESULTS MARKER"),
        createElement(ResultsReadyBeacon, { postcode: "LU7 2XW", homeKey: null }),
      );
    }

    renderScreen("LU7 2XW", createElement(SlowResults));
    await runCheckToAdvance();

    // The check is sealed (5 of 5) and every part has
    // settled — but the results have not resolved, so
    // the screen must still stand and no fallback must
    // be visible.
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(true);
    expect(container.textContent).toContain("5 of 5");

    releaseResults();
    resolved = true;
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(CHECKING_ADVANCE_MS);
    });

    // The beacon fired, the reveal followed, and no
    // fallback was visible at any point.
    expect(container.textContent).toContain("RESULTS MARKER");
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(false);
  });

  it("the screen holds when the results never resolve (Sample B, BUG-452)", async () => {
    function NeverResults(): ReactNode {
      throw new Promise<void>(() => {});
    }

    renderScreen("LU7 2XX", createElement(NeverResults));
    await runCheckToAdvance();

    // Still waiting on the results — the screen stands.
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(true);
    expect(container.textContent).toContain("5 of 5");

    // Well past the old 15s guard: the screen still
    // holds and no fallback is visible — Sample B
    // removed the timed reveal, so a stuck results
    // render waits rather than flipping into the
    // intermediate page.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(true);
    expect(container.textContent).toContain("5 of 5");
  });

  it("a failed results render still releases the screen (the failure branch fires the beacon)", async () => {
    // A fresh postcode, not the first test's: the beacon
    // writes its key to a window flag that outlives a
    // test in this jsdom run, and the screen reads that
    // flag on mount — reusing the first test's postcode
    // would start this screen already released.
    let releaseResults!: () => void;
    let resolved = false;
    const resultsPromise = new Promise<void>((resolve) => {
      releaseResults = resolve;
    });
    function FailedResults() {
      if (!resolved) throw resultsPromise;
      // The production failure branch: the beacon plus
      // the failure view, in place of the results.
      return createElement(
        "div",
        null,
        createElement("p", null, "FAILURE MARKER"),
        createElement(ResultsReadyBeacon, { postcode: "LU7 2XY", homeKey: null }),
      );
    }

    renderScreen("LU7 2XY", createElement(FailedResults));
    await runCheckToAdvance();

    // The check is sealed and every part has settled —
    // but the results have not resolved, so the screen
    // still stands and no fallback must be visible.
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(true);
    expect(container.textContent).toContain("5 of 5");

    releaseResults();
    resolved = true;
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(CHECKING_ADVANCE_MS);
    });

    // The beacon fired from the failure branch, the
    // reveal followed, and the failure view shows —
    // no fallback was visible at any point.
    expect(container.textContent).toContain("FAILURE MARKER");
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(false);
  });

  it("the pacing seals while the elapsed ticker runs (BUG-453)", async () => {
    // The 100 ms elapsed ticker re-renders the screen
    // every 100 ms. The pacing effect must still advance
    // a group every CHECKING_ROW_MS: its outcome input
    // has to be stable across those re-renders, or the
    // effect restarts its timer on every tick and the
    // seal never completes — the screen then holds
    // forever on a warm check, which is how 16 of the
    // 17 CI #452 failures presented.
    //
    // A single long timer advance cannot prove this:
    // act() batches the ticker's setState updates, so
    // the pacing timer fires on schedule inside one
    // jump. Advancing in 100 ms steps with a flush
    // after each is what a real browser does — and it
    // is what restarts the pacing timer on the unfixed
    // code, so this test fails there (doneCount stuck
    // at 0) and passes with the outcomes memoized.
    function NeverResults(): ReactNode {
      throw new Promise<void>(() => {});
    }

    renderScreen("LU7 2XZ", createElement(NeverResults));
    await act(async () => {});
    for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
    }
    expect(container.textContent).toContain("5 of 5");
  });

  it("the safety bar stays below 100% until the flood answer settles (BUG-455)", async () => {
    // The seven sub-steps can all land while the flood
    // part is still composing: the bar is done/7, so it
    // reads 100% and sits there while "Finishing the
    // flood answer…" runs — the founder's CM1 7QR check
    // showed the bar full at 3.9 s and holding to 11.5 s.
    // The flood answer settling is the bar's final step,
    // so the bar reads 100% only when the row completes.
    //
    // FAIL-BEFORE: on the unfixed code the bar is 7/7
    // once the sub-steps land, even though the flood part
    // has not settled. PASS-WITH-FIX: the bar is 7/8
    // until the flood part settles, then 8/8.
    //
    // A fresh postcode: the beacon writes its key to a
    // window flag that outlives a test in this jsdom run
    // (see the failure-branch test above), and reusing
    // an earlier test's postcode would start this screen
    // already released.
    let releaseFlood!: (value: unknown) => void;
    const floodBody = new Promise<unknown>((resolve) => {
      releaseFlood = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/check/flood-layer")) {
          return { ok: true, json: async () => ({ state: "done" }) };
        }
        if (url.includes("/api/check/flood?")) {
          return { ok: true, json: async () => floodBody };
        }
        const part = url.split("/api/check/")[1]?.split("?")[0] ?? "";
        return { ok: true, json: async () => partPayload(part) };
      }),
    );

    function NeverResults(): ReactNode {
      throw new Promise<void>(() => {});
    }

    renderScreen("LU7 2XA", createElement(NeverResults));
    await act(async () => {});
    // Advance in 100 ms steps (the real browser's
    // rhythm, per the BUG-453 test) until the safety row
    // is active — four rows at 720 ms each. The flood
    // part is still pending, so the safety row cannot
    // complete and stays active.
    for (let elapsed = 0; elapsed < 5_000; elapsed += 100) {
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
    }
    await act(async () => {});

    const safetyBar = () =>
      container.querySelector('[role="progressbar"][aria-label="Safety check progress"]');
    const bar = safetyBar();
    expect(bar).not.toBeNull();
    // All seven sub-steps have landed but the flood part
    // has not settled — the bar must not read 100%.
    expect(Number(bar!.getAttribute("aria-valuenow"))).toBeLessThan(
      Number(bar!.getAttribute("aria-valuemax")),
    );

    // Settle the flood part: the row's answer is ready,
    // so the bar reads 100%.
    releaseFlood([]);
    await act(async () => {});
    const barAfter = safetyBar();
    expect(barAfter).not.toBeNull();
    expect(Number(barAfter!.getAttribute("aria-valuenow"))).toBe(
      Number(barAfter!.getAttribute("aria-valuemax")),
    );
  });
});
