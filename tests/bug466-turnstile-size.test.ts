// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PostcodeBox from "../components/PostcodeBox";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// BUG-466 — the Turnstile widget must be rendered with
// a size the library accepts. The nightly smoke run
// (run 48598713362, commit 9ac68b77) failed the BUG-459
// no-page-error test with 3 identical page errors:
// "Uncaught TurnstileError: [Cloudflare Turnstile]
// Invalid value for parameter "size", expected
// "compact", "flexible", or "normal", got
// "invisible"." The render call passed size
// "invisible", which the live Turnstile library
// rejects — "invisible" is the widget's dashboard
// mode, not a size. The proof here is behavioural, in
// jsdom, with a stubbed window.turnstile that records
// the render options: the mounted box must render the
// widget with a valid size. The first case FAILS before
// the fix (size "invisible") and PASSES after it (size
// "flexible").
//
// The widget stays invisible after the fix for two
// reasons the test also pins: the slot it renders into
// carries the turnstile-slot class (display:none in
// app/globals.css), and the library ignores size for
// invisible-mode widgets. The size value can therefore
// never make the widget visible.

const VALID_SIZES = ["compact", "flexible", "normal"] as const;

describe("BUG-466 — the Turnstile widget renders with a valid size", () => {
  let container: HTMLDivElement;
  let root: Root;
  let renderCalls: { container: HTMLElement; options: Record<string, unknown> }[];
  let savedSiteKey: string | undefined;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    renderCalls = [];
    savedSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
    vi.stubGlobal("turnstile", {
      render: (element: HTMLElement, options: Record<string, unknown>) => {
        renderCalls.push({ container: element, options });
        return "test-widget";
      },
      execute: () => {},
      reset: () => {},
      remove: () => {},
      getResponse: () => "",
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    if (savedSiteKey === undefined) delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    else process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = savedSiteKey;
  });

  async function mountBox() {
    act(() => {
      root.render(createElement(PostcodeBox));
    });
    // renderWidget runs on a promise chain after the
    // mount effect — flush microtasks and a macrotask
    // so the render call has landed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("renders the widget with a size the Turnstile library accepts", async () => {
    await mountBox();
    expect(renderCalls).toHaveLength(1);
    const size = renderCalls[0].options.size;
    expect(VALID_SIZES).toContain(size);
    expect(renderCalls[0].options.sitekey).toBe("1x00000000000000000000AA");
  });

  it("renders the widget into the hidden slot, so the size can never show it", async () => {
    await mountBox();
    expect(renderCalls).toHaveLength(1);
    const slot = container.querySelector(".turnstile-slot");
    expect(slot).not.toBeNull();
    expect(renderCalls[0].container).toBe(slot);
  });
});
