// @vitest-environment jsdom
import { act, createElement, Suspense, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CheckingScreen from "../components/CheckingScreen";
import ResultsReadyBeacon from "../components/ResultsReadyBeacon";
import { CHECKING_ADVANCE_MS, CHECKING_ROW_MS } from "../lib/journey";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// BUG-446 — the held reveal must not remount the
// results tree. BUG-442's reveal swapped the hidden
// holder for a bare tree (`if (complete) return
// <>{children}</>`), so React unmounted the hidden
// Results tree and mounted a fresh one. Everything
// that fires on mount inside Results fired twice —
// CheckCompletedBeacon posted check_completed once
// for the hidden mount and once for the revealed
// remount (run #37: 2 posts for rung 2, exactly-once
// assertion at e2e/journey-events.e2e.ts:177).
//
// The proof here is behavioural, in jsdom, on the
// BUG-442 harness: the child counts its own mounts
// the way the beacon counts its fires (an effect
// that runs once per mount). FAILS before the fix
// (the reveal remounts: count 2) and PASSES after
// it (one mounted tree, hidden toggled: count 1).
// The second half of the test pins what the fix
// must preserve: during the check the results are
// mounted but hidden — the visitor sees no results
// (the BUG-442 held reveal, e2e/journey.e2e.ts:259's
// stands-alone case).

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

describe("BUG-446 — the reveal must not remount the results tree", () => {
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
  // (five rows) plus the advance window. The pacing
  // schedules its next timer from an effect, so each
  // row needs its own advance-and-flush step.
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

  function checkingFrameStands(): boolean {
    return container.querySelector("section.checking") !== null;
  }

  it("the results tree mounts exactly once across the reveal", async () => {
    let mountCount = 0;
    function CountingResults() {
      // The beacon's shape: an effect that runs once
      // per mount, so a remount counts twice.
      useEffect(() => {
        mountCount += 1;
      }, []);
      return createElement(
        "div",
        { className: "results" },
        createElement("p", null, "RESULTS MARKER"),
        createElement(ResultsReadyBeacon, { postcode: "CM3 2JT", homeKey: null }),
      );
    }

    renderScreen("CM3 2JT", createElement(CountingResults));
    await act(async () => {});

    // Mounted once, hidden, while the check runs —
    // the visitor sees no results.
    expect(mountCount).toBe(1);
    const resultsEl = container.querySelector(".results");
    expect(resultsEl).not.toBeNull();
    expect(resultsEl!.closest("div[hidden]")).not.toBeNull();
    expect(checkingFrameStands()).toBe(true);

    await runCheckToAdvance();

    // The reveal happened — and the tree was not
    // remounted to get there.
    expect(container.textContent).toContain("RESULTS MARKER");
    expect(checkingFrameStands()).toBe(false);
    expect(mountCount).toBe(1);
  });
});
