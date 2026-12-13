// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ResultsNavigator from "../components/ResultsNavigator";
import type { TabItem } from "../components/Tabs";

// React's act() reads this flag lazily; without it every
// act() call logs "not configured to support act(...)" to
// stderr (harmless, but noisy).
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// Clickable pills (founder direction, 9 Dec 2026): the
// interaction the static-markup tests cannot prove — a tap
// switches the tab, scrolls to the section, flashes it and
// posts pill_clicked. jsdom has no layout and no
// scrollIntoView, so the scroll is observed through a stub
// and the beacon through a fetch stub; the served-page
// behaviour (real scroll, real viewport) is the e2e spec's
// e2e/pill-navigation.e2e.ts, which CI runs.

const scrollIntoView = vi.fn();

function section(key: string, heading: string): ReactNode {
  return createElement(
    "section",
    { className: "results-section", "data-section": key, tabIndex: -1 },
    createElement("h3", { className: "results-section__heading" }, heading),
  );
}

function tabsWithoutFlood(): TabItem[] {
  return [
    {
      id: "family",
      label: "Family Checks",
      panel: createElement(
        "div",
        { className: "results-tab", "data-tab": "family" },
        section("schools-primary", "Primary schools"),
      ),
    },
    {
      id: "home",
      label: "Home, Costs & Risks",
      panel: createElement(
        "div",
        { className: "results-tab", "data-tab": "home" },
        section("costs", "Costs"),
      ),
    },
  ];
}

function tabsWithFlood(): TabItem[] {
  const tabs = tabsWithoutFlood();
  return tabs.map((tab) =>
    tab.id === "home"
      ? {
          ...tab,
          panel: createElement(
            "div",
            { className: "results-tab", "data-tab": "home" },
            section("costs", "Costs"),
            section("flood", "Flood"),
          ),
        }
      : tab,
  );
}

const pills = [
  { label: "Primary", figure: "0.3 mi", band: "green" as const },
  { label: "Secondary", figure: "0.9 mi", band: "green" as const },
  { label: "Flood", figure: "Very low", band: "green" as const },
];

describe("results navigator — pill taps", () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    scrollIntoView.mockClear();
    window.HTMLElement.prototype.scrollIntoView = scrollIntoView as unknown as (
      this: HTMLElement,
    ) => void;
    // Reduced motion: the jump takes the deterministic
    // "auto" path instead of a smooth scroll jsdom cannot
    // perform.
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    vi.stubGlobal("crypto", { randomUUID: () => "test-uuid" });
    fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function render(tabs: TabItem[]) {
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(ResultsNavigator, { pills, tabs }));
    });
  }

  function pillButton(label: string): HTMLButtonElement {
    const button = container.querySelector(
      `button[aria-label="See the ${label} section"]`,
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    return button!;
  }

  function tabButton(label: string): HTMLButtonElement {
    const button = [...container.querySelectorAll('[role="tab"]')].find(
      (el) => el.textContent === label,
    ) as HTMLButtonElement | undefined;
    expect(button).toBeDefined();
    return button!;
  }

  function postedEvents(): { event: string; details?: Record<string, unknown> }[] {
    return fetchMock.mock.calls.map((call) => JSON.parse(String(call[1].body)));
  }

  it("a pill tap switches to its tab, scrolls to the section, flashes it and posts pill_clicked", async () => {
    await render(tabsWithFlood());
    await act(async () => {
      pillButton("Flood").click();
    });

    expect(tabButton("Home, Costs & Risks").getAttribute("aria-selected")).toBe("true");
    const flood = container.querySelector('[data-section="flood"]') as HTMLElement;
    expect(flood.classList.contains("results-section--flash")).toBe(true);
    expect(scrollIntoView).toHaveBeenCalled();
    expect(scrollIntoView.mock.calls[0][0]).toEqual({ behavior: "auto", block: "start" });
    expect(scrollIntoView.mock.instances[0]).toBe(flood);
    const pillPosts = postedEvents().filter((post) => post.event === "pill_clicked");
    expect(pillPosts).toHaveLength(1);
    expect(pillPosts[0].details).toEqual({ pill: "Flood", tab: "home", section: "flood" });
  });

  it("a pill on the already-open tab scrolls straight to its section", async () => {
    await render(tabsWithFlood());
    await act(async () => {
      pillButton("Primary").click();
    });

    expect(tabButton("Family Checks").getAttribute("aria-selected")).toBe("true");
    const schools = container.querySelector('[data-section="schools-primary"]') as HTMLElement;
    expect(schools.classList.contains("results-section--flash")).toBe(true);
    expect(scrollIntoView.mock.instances[0]).toBe(schools);
    expect(postedEvents().filter((post) => post.event === "pill_clicked")).toHaveLength(1);
  });

  it("a pill whose section was not served lands at the top of the visible tab", async () => {
    await render(tabsWithoutFlood());
    await act(async () => {
      pillButton("Flood").click();
    });

    expect(tabButton("Home, Costs & Risks").getAttribute("aria-selected")).toBe("true");
    expect(scrollIntoView).toHaveBeenCalled();
    const target = scrollIntoView.mock.instances[0] as HTMLElement;
    expect(target.classList.contains("tabs__panel")).toBe(true);
    expect(target.getAttribute("hidden")).toBeNull();
    expect(postedEvents().filter((post) => post.event === "pill_clicked")).toHaveLength(1);
  });
});
