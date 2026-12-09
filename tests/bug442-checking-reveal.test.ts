// @vitest-environment jsdom
import { act, createElement, Suspense, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CheckingScreen from "../components/CheckingScreen";
import ResultsReadyBeacon from "../components/ResultsReadyBeacon";
import { CHECKING_ADVANCE_MS, CHECKING_RESULTS_WAIT_MS, CHECKING_ROW_MS } from "../lib/journey";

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
// reveal waits for the beacon). The second case
// pins the stick guard (BUG-003): if the results
// never resolve, the screen still releases after
// 15s — showing the fallback as the honest
// degradation, never sticking.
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

  it("the stick guard releases the reveal after 15s when the results never resolve", async () => {
    function NeverResults(): ReactNode {
      throw new Promise<void>(() => {});
    }

    renderScreen("LU7 2XX", createElement(NeverResults));
    await runCheckToAdvance();

    // Still waiting on the results — the screen stands.
    expect(fallbackVisible()).toBe(false);
    expect(checkingFrameStands()).toBe(true);
    expect(container.textContent).toContain("5 of 5");

    await act(async () => {
      vi.advanceTimersByTime(CHECKING_RESULTS_WAIT_MS);
    });

    // The guard fired: the reveal happened anyway, and
    // the fallback shows as the honest degradation for
    // a broken results render (BUG-003: never stick).
    expect(fallbackVisible()).toBe(true);
    expect(checkingFrameStands()).toBe(false);
  });
});
