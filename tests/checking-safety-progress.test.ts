// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CheckingScreen from "../components/CheckingScreen";
import {
  CHECKING_ALMOST_THERE_LINE,
  CHECKING_ALMOST_THERE_MS,
  CHECKING_ROW_MS,
  CHECKING_SAFETY_SUBSTEPS,
} from "../lib/journey";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The safety row's real progress (founder ruling, 9 Dec
// 2026): while Safety & surroundings runs, the row shows
// a determinate bar, the live sub-step, elapsed seconds
// and — after about 5 s — the "Almost there" line. The
// sub-steps advance on real signals only: the crime
// sub-step when the crime part settles, each flood
// sub-step when its layer call answers. Modelled on the
// BUG-442 test: fake timers, mocked fetch, the flood
// part and the layer calls held behind gates the test
// releases one by one.

const FLOOD_LAYERS = CHECKING_SAFETY_SUBSTEPS.filter((substep) => substep.key !== "crime").map(
  (substep) => substep.key,
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function partPayload(part: string): unknown {
  if (part === "nearby")
    return {
      schools: { state: "done", line: "Nearest primary 0.4 miles away" },
      health: { state: "done", line: "Nearest GP 0.6 miles away" },
    };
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

describe("the safety row's real progress", () => {
  let container: HTMLDivElement;
  let root: Root;
  let floodGate: ReturnType<typeof deferred<{ ok: boolean; json: () => Promise<unknown> }>>;
  let layerGates: Map<string, ReturnType<typeof deferred<void>>>;
  let failLayer: string | null;
  let pageErrors: unknown[];

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    floodGate = deferred();
    layerGates = new Map(FLOOD_LAYERS.map((key) => [key, deferred<void>()]));
    failLayer = null;
    pageErrors = [];
    window.addEventListener("page_error", (event: Event) => {
      pageErrors.push((event as CustomEvent).detail);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const after = url.split("/api/check/")[1] ?? "";
        const part = after.split("?")[0];
        if (part === "flood-layer") {
          const layer = new URL(url, "http://test").searchParams.get("layer") ?? "";
          if (failLayer === layer) return { ok: false, json: async () => ({}) };
          const gate = layerGates.get(layer);
          return {
            ok: true,
            json: async () => {
              if (gate) await gate.promise;
              return { layer, state: "done" };
            },
          };
        }
        if (part === "flood") return floodGate.promise;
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

  function renderScreen() {
    act(() => {
      root.render(
        // eslint-disable-next-line react/no-children-prop -- createElement's props must carry children for typecheck (React 19 types require it in the props object); the rule's separate-arguments form fails tsc here (the BUG-402 test's same shape).
        createElement(CheckingScreen, {
          postcode: "CM3 2JT",
          homeKey: null,
          heading: "Checking this home",
          eyebrow: { lead: "CM3 2JT", town: null },
          children: createElement("div", null, "RESULTS MARKER"),
        }),
      );
    });
  }

  // Settle the fast parts, then pace the first four rows
  // so Safety & surroundings becomes the active row —
  // the flood part stays held, so it stays active.
  async function runCheckToSafety() {
    await act(async () => {});
    for (let row = 0; row < 4; row += 1) {
      await act(async () => {
        vi.advanceTimersByTime(CHECKING_ROW_MS);
      });
    }
  }

  function progressBar(): Element | null {
    return container.querySelector(".checking__row-progress");
  }

  // The segmented rendering (founder pick, 10 Dec 2026):
  // eight segments, one per real step — a filled segment
  // is a landed step, an unfilled one the track.
  function segments(): Element[] {
    return Array.from(container.querySelectorAll(".checking__row-progress-segment"));
  }

  function doneSegments(): number {
    return segments().filter((segment) =>
      segment.classList.contains("checking__row-progress-segment--done"),
    ).length;
  }

  function substepLine(): string {
    return container.querySelector(".checking__row-sub")?.textContent ?? "";
  }

  function safetyRow(): Element | null {
    const rows = container.querySelectorAll(".checking__row");
    return rows[rows.length - 1] ?? null;
  }

  async function releaseLayer(key: string) {
    layerGates.get(key)!.resolve();
    await act(async () => {});
  }

  it("advances the bar and the sub-step as each layer lands, on real signals only", async () => {
    renderScreen();
    await runCheckToSafety();

    // The crime part settled fast, so the bar starts at
    // 1 of 8 with the first flood layer the live step.
    const bar = progressBar();
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("aria-valuenow")).toBe("1");
    expect(bar?.getAttribute("aria-valuemax")).toBe(String(CHECKING_SAFETY_SUBSTEPS.length + 1));
    // Eight segments, one per step — one filled here.
    expect(segments()).toHaveLength(8);
    expect(doneSegments()).toBe(1);
    expect(substepLine()).toContain("Flood: reading flood zones");
    // The clock restarts as the row becomes active.
    expect(substepLine()).toContain("0.0s");

    await releaseLayer("flood_zone");
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("2");
    expect(doneSegments()).toBe(2);
    expect(substepLine()).toContain("Flood: rivers & sea");

    await releaseLayer("rofrs");
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("3");
    expect(doneSegments()).toBe(3);
    expect(substepLine()).toContain("Flood: surface water");

    await releaseLayer("rofsw");
    await releaseLayer("defences");
    await releaseLayer("rofrs_cc");
    await releaseLayer("rofsw_cc");
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("7");
    expect(segments()).toHaveLength(8);
    expect(doneSegments()).toBe(7);
    // Every layer has landed; the bundle is composing —
    // the bar reads 7 of 8 here (BUG-455), not 100%,
    // until the flood part settles.
    expect(substepLine()).toContain("Finishing the flood answer");

    // The row still completes only on the flood part's
    // settlement — the progress never completes it.
    expect(container.textContent).toContain("4 of 5");
    floodGate.resolve({ ok: true, json: async () => [] });
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(CHECKING_ROW_MS);
    });
    expect(container.textContent).toContain("5 of 5");
    expect(progressBar()).toBeNull();
    // The completed row shows the outcome line once —
    // no second or duplicate line was added.
    const rowText = safetyRow()?.textContent ?? "";
    const matches = rowText.match(/199 recorded crimes/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(pageErrors).toEqual([]);
  });

  it("shows the Almost there line only once the row has run about 5 seconds", async () => {
    expect(CHECKING_ALMOST_THERE_MS).toBe(5_000);
    renderScreen();
    await runCheckToSafety();

    expect(container.textContent).not.toContain(CHECKING_ALMOST_THERE_LINE);
    await act(async () => {
      vi.advanceTimersByTime(4_900);
    });
    expect(container.textContent).not.toContain(CHECKING_ALMOST_THERE_LINE);
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).toContain(CHECKING_ALMOST_THERE_LINE);
    expect(pageErrors).toEqual([]);
  });

  it("counts the elapsed seconds up while the row runs", async () => {
    renderScreen();
    await runCheckToSafety();
    expect(substepLine()).toContain("0.0s");
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    const match = /(\d+\.\d)s/.exec(substepLine());
    expect(match).not.toBeNull();
    const seconds = Number(match?.[1]);
    expect(seconds).toBeGreaterThanOrEqual(1.3);
    expect(seconds).toBeLessThanOrEqual(1.6);
  });

  it("a failed layer call never stalls the row", async () => {
    failLayer = "rofsw";
    renderScreen();
    await runCheckToSafety();

    // The failed layer's sub-step stays pending — the
    // bar stops at 6 of 8 — but the row still completes
    // the moment the flood part settles (BUG-003).
    for (const key of ["flood_zone", "rofrs", "defences", "rofrs_cc", "rofsw_cc"]) {
      await releaseLayer(key);
    }
    await act(async () => {});
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("6");
    // The failed layer's segment stays unfilled with the
    // other pending one — eight segments, six filled.
    expect(segments()).toHaveLength(8);
    expect(doneSegments()).toBe(6);
    expect(substepLine()).toContain("Flood: surface water");
    floodGate.resolve({ ok: true, json: async () => [] });
    await act(async () => {});
    await act(async () => {
      vi.advanceTimersByTime(CHECKING_ROW_MS);
    });
    expect(container.textContent).toContain("5 of 5");
    expect(progressBar()).toBeNull();
    // A failed progress call is not a check failure:
    // no page_error fired for it.
    expect(pageErrors).toEqual([]);
  });
});
