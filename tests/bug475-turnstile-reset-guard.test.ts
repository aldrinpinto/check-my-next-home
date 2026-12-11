// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PostcodeBox from "../components/PostcodeBox";
import { TURNSTILE_BLOCK_LINE } from "../lib/journey";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// BUG-475 — a Turnstile reset that throws must not
// leave the form busy.
//
// Sentry caught it live on the play site (11 Dec 2026
// ~14:09 IST): TurnstileError "[Cloudflare Turnstile]
// Nothing to reset found for provided container." on /.
// The submit handler's 403 branch reset the widget with
// no try/catch — guarded only by the ref being non-null
// — so a throw skipped setBusy(false) and the visitor
// could not retry after the block message showed. The
// sibling removeWidget wraps remove() in try/catch.
//
// The dead-widget state is a stale ref: the widget is
// gone but the ref still holds its ID (removal outside
// removeWidget, a container detached on re-render, or a
// StrictMode-abandoned render). This test builds that
// state honestly through the component's own flow: the
// token arrives from the widget's callback (so it stays
// cached in tokenRef), then the site key changes and the
// mount effect renders a fresh widget while the token
// stays cached — so the next submit takes the cached
// token, answers 403, and reaches the reset with a live
// ref. The stubbed reset throws the exact live error.
// The proof is behavioural: the block message shows AND
// the submit button is enabled again, so the visitor
// can retry. The test FAILS before the fix (the throw
// skips setBusy(false), the button stays disabled) and
// PASSES after it.

describe("BUG-475 — a throwing Turnstile reset leaves the form usable", () => {
  let container: HTMLDivElement;
  let root: Root;
  let renderCalls: { container: HTMLElement; options: Record<string, unknown> }[];
  let resetCalls: string[];
  let savedSiteKey: string | undefined;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    renderCalls = [];
    resetCalls = [];
    savedSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
    let widgetCount = 0;
    vi.stubGlobal("turnstile", {
      render: (element: HTMLElement, options: Record<string, unknown>) => {
        renderCalls.push({ container: element, options });
        widgetCount += 1;
        return `test-widget-${widgetCount}`;
      },
      execute: () => {},
      reset: (widgetId: string) => {
        resetCalls.push(widgetId);
        throw new Error("[Cloudflare Turnstile] Nothing to reset found for provided container.");
      },
      remove: () => {},
      getResponse: () => "",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/resolve")) {
          return { status: 403, ok: false, json: async () => ({}) };
        }
        return { status: 200, ok: true, json: async () => ({ groups: [] }) };
      }),
    );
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

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  async function mountBox() {
    act(() => {
      root.render(createElement(PostcodeBox));
    });
    await flush();
  }

  function typePostcode(value: string) {
    const input = container.querySelector('input[name="postcode"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  async function submitForm() {
    const form = container.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await flush();
  }

  it("shows the block message and re-enables the button when reset throws", async () => {
    await mountBox();
    expect(renderCalls).toHaveLength(1);

    // The widget delivers a token through its callback,
    // which caches the token and removes the widget.
    const callback = renderCalls[0].options.callback as (token: string) => void;
    act(() => {
      callback("test-token");
    });

    // The site key changes: the mount effect renders a
    // fresh widget while the cached token survives, so
    // the next submit takes the cached token and reaches
    // the 403 branch with a live widget ref.
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "1x00000000000000000000BB";
    act(() => {
      root.render(createElement(PostcodeBox));
    });
    await flush();
    expect(renderCalls).toHaveLength(2);

    typePostcode("SW1A 1AA");
    await submitForm();

    // The 403 branch ran the reset against the live ref
    // and it threw the live error.
    expect(resetCalls).toEqual(["test-widget-2"]);
    // The block message shows, and — the BUG-475 pin —
    // the form is usable again despite the throw.
    expect(container.textContent).toContain(TURNSTILE_BLOCK_LINE);
    const button = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });
});
