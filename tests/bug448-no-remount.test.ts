// @vitest-environment jsdom
import { act, createElement, Suspense, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import DistrictCheckingScreen from "../components/DistrictCheckingScreen";
import { CHECKING_ADVANCE_MS, CHECKING_ROW_MS } from "../lib/journey";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// BUG-448 — the district twin of BUG-446. The held
// reveal must not remount the results tree. BUG-442's
// reveal swapped the hidden holder for a bare tree
// (`if (complete) return <>{children}</>`), so React
// unmounted the hidden Results tree and mounted a
// fresh one. Everything that fires on mount inside
// Results fired twice — CheckCompletedBeacon (rung 3,
// app/search/page.tsx) posted check_completed once
// for the hidden mount and once for the revealed
// remount. Run #37's journey-events test does not
// cover the district journey, so it did not fail —
// but the mechanism is proven identical to the home
// screen's, so the district screen gets the same
// fix (one mounted tree, hidden toggled).
//
// The proof here is behavioural, in jsdom, on the
// BUG-446 harness's shape: the child counts its own
// mounts the way the beacon counts its fires (an
// effect that runs once per mount). FAILS before the
// fix (the reveal remounts: count 2) and PASSES
// after it (one mounted tree, hidden toggled:
// count 1). The second half of the test pins what
// the fix must preserve: during the check the
// results are mounted but hidden — the visitor sees
// no results — and the reveal shows the results
// themselves, never the Suspense fallback.

const GROUP_KEYS = ["family", "neighbourhood", "home", "nearby"] as const;

function partPayload(group: string): unknown {
  return {
    kind: "district",
    group,
    outward: "CM3",
    result: { state: "done", line: `Checked ${group} across the district` },
    postTown: null,
    county: null,
  };
}

describe("BUG-448 — the district reveal must not remount the results tree", () => {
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
        const group = part.replace("district-", "");
        return { ok: true, json: async () => partPayload(group) };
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

  function renderScreen(outward: string, results: ReactNode) {
    act(() => {
      root.render(
        // eslint-disable-next-line react/no-children-prop -- createElement's props must carry children for typecheck (React 19 types require it in the props object); the rule's separate-arguments form fails tsc here (the BUG-402 test's same shape).
        createElement(DistrictCheckingScreen, {
          outward,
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
  // (four rows) plus the advance window. BUG-286: when
  // every outcome already exists the screen jumps to
  // all four groups on a zero-delay timer, so the
  // first advance covers the jump as well as a row.
  async function runCheckToAdvance() {
    await act(async () => {});
    for (let row = 0; row < GROUP_KEYS.length; row += 1) {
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
      );
    }

    renderScreen("CM3", createElement(CountingResults));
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
    // remounted to get there. The results themselves
    // show, never the Suspense fallback.
    expect(container.textContent).toContain("RESULTS MARKER");
    expect(container.querySelector(".results-loading")).toBeNull();
    expect(checkingFrameStands()).toBe(false);
    expect(mountCount).toBe(1);
  });
});
