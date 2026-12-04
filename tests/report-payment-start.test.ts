// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ReportPaymentPage, {
  resetReportPaymentDiagnosticsForTests,
} from "../components/ReportPaymentPage";
import type { ReportDoorIdentity } from "../lib/report-door";
import {
  buildReportPaymentView,
  PAYMENT_CARD_LOAD_FAILED_LINE,
  PAYMENT_START_FAILED_LINE,
  PAYMENT_STARTING_LINE,
} from "../lib/report-payment";

// BUG-398 — the payment page's Card / Revolut Pay rows
// needed TWO taps before the card-detail fields
// appeared: while the intent fetch was in flight
// nothing changed visibly, and the second tap hit the
// creatingFor guard — a silent no-op — so it looked
// like the second click did it. The proof here is
// behavioural, in jsdom: one tap shows the starting
// state on the tapped row at once (before the intent
// resolves), and further taps during the flight create
// no second intent. The provider's element is mocked
// out entirely — the rows live before any intent, and
// the panel mounts from the mocked load, never from
// the provider's script — and the intent itself is a
// deferred fetch, so the flight can be held open.
//
// The Playwright harness cannot carry this proof: the
// served app there has no payment keys, so no payment
// can start, and the sandbox has no Postgres for the
// served harness at all. This file is the proof, and
// it runs in the prepush vitest gate.
//
// BUG-398 follow-up (28 Nov 2026, founder video):
// the first fix stopped at the intent — the starting
// state cleared the moment the fetch resolved, but
// the element still had to load, and in that window
// there was no in-flight feedback at all: the panel
// stood blank with a live Pay button, so a second
// tap looked like the one that did it. The starting
// state now lives until the element reports ready
// (onReady), and the panel's Pay button and status
// line carry it. The mocked element captures its
// onReady so the tests can fire it; the mocked
// useStripe returns a controllable value so the
// tests can stand in the loaded-but-not-ready
// window (stripe resolved, element not ready).

import type { Stripe } from "@stripe/stripe-js";
import { loadStripe } from "@stripe/stripe-js";

// The mocked provider's controllable state: the
// onReady the mocked PaymentElement captured, and
// the value the mocked useStripe returns. Both
// default to null — the existing tests' world,
// where the provider never resolves.
//
// BUG-398 onLoadError wiring (4 Dec 2026): the
// mocked element also captures its onLoadError, so
// the tests can fire a load failure the way the
// provider would.
//
// BUG-398 Gen-3 diagnostic (4 Dec 2026): the mocked
// element also captures its onLoaderStart and
// onChange, so the tests can fire the loader and the
// first change the way the provider would — the
// timeline the watchdog's snapshot names.
const stripeTestState = vi.hoisted(() => ({
  onReady: null as (() => void) | null,
  onLoadError: null as
    | ((event: { elementType: "payment"; error: { message?: string; code?: string } }) => void)
    | null,
  onLoaderStart: null as ((event: { elementType: "payment" }) => void) | null,
  onChange: null as ((event: { complete: boolean }) => void) | null,
  stripe: null as unknown,
}));

vi.mock("@stripe/stripe-js", () => ({
  // A null resolution IS the BUG-326 load failure, so
  // the mock resolves a fake object. Nothing calls a
  // method on it: the panel's own stripe comes from
  // the mocked useStripe below, which stays null, so
  // the panel stands on its loading line after the
  // intent.
  loadStripe: vi.fn(async () => ({ fakeStripe: true }) as unknown as Stripe),
}));
vi.mock("@stripe/react-stripe-js", () => ({
  Elements: (props: { children?: ReactNode }) => props.children ?? null,
  PaymentElement: (props: {
    onReady?: () => void;
    onLoadError?: (event: {
      elementType: "payment";
      error: { message?: string; code?: string };
    }) => void;
    onLoaderStart?: (event: { elementType: "payment" }) => void;
    onChange?: (event: { complete: boolean }) => void;
  }) => {
    stripeTestState.onReady = props.onReady ?? null;
    stripeTestState.onLoadError = props.onLoadError ?? null;
    stripeTestState.onLoaderStart = props.onLoaderStart ?? null;
    stripeTestState.onChange = props.onChange ?? null;
    return null;
  },
  useStripe: () => stripeTestState.stripe,
  useElements: () => null,
}));

const HOME: ReportDoorIdentity = {
  kind: "home",
  subject: "19 Birkdale Rise",
  subline: "Hatfield Peverel, CM3 2JT",
  postcode: "CM3 2JT",
  homeKey: "19||BIRKDALE RISE",
};

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

describe("BUG-398 — one tap starts the payment visibly", () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;
  let resolveIntent!: (value: unknown) => void;

  beforeEach(() => {
    // BUG-398 Gen-2: the module diagnostic state
    // (mount count, started flag) lives for the page
    // load, so it resets before every case — without
    // this, a payment started in one case would
    // false-fire the remount tripwire on the next
    // case's mount.
    resetReportPaymentDiagnosticsForTests();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const intentPromise = new Promise((resolve) => {
      resolveIntent = resolve;
    });
    fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/payments/intent") return intentPromise;
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    stripeTestState.onReady = null;
    stripeTestState.onLoadError = null;
    stripeTestState.onLoaderStart = null;
    stripeTestState.onChange = null;
    stripeTestState.stripe = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderPage() {
    act(() => {
      root.render(
        createElement(ReportPaymentPage, {
          view: buildReportPaymentView(HOME),
          publishableKey: "pk_test_throwaway",
          postcode: "CM3 2JT",
          homeKey: "19||BIRKDALE RISE",
        }),
      );
    });
  }

  function methodRows(): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>(".report-payment__method")];
  }

  function payButton(): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>(".report-payment__pay");
    if (!button) throw new Error("expected the Pay button");
    return button;
  }

  function intentCalls(): unknown[][] {
    return fetchMock.mock.calls.filter(([url]) => url === "/api/payments/intent");
  }

  it("one tap on the Card row shows its starting state at once, and further taps during the flight start no second intent", async () => {
    renderPage();
    const email = container.querySelector<HTMLInputElement>('input[type="email"]');
    const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!email || !consent) throw new Error("expected the email field and the consent tick");
    act(() => {
      setInputValue(email, "buyer@example.co.uk");
      consent.click();
    });

    const [cardRow, revolutRow] = methodRows();
    if (!cardRow || !revolutRow) throw new Error("expected both method rows");
    expect(cardRow.textContent).toContain("Card");

    // The first tap: the intent fetch is held open, so
    // the row must ALREADY show its starting state —
    // before anything resolves.
    act(() => {
      cardRow.click();
    });
    expect(intentCalls()).toHaveLength(1);
    expect(cardRow.textContent).toContain(PAYMENT_STARTING_LINE);
    expect(cardRow.disabled).toBe(true);
    expect(revolutRow.disabled).toBe(true);
    expect(payButton().disabled).toBe(true);

    // Further taps during the flight — the same row,
    // the other row, Pay — start no second intent.
    act(() => {
      cardRow.click();
      revolutRow.click();
      payButton().click();
    });
    expect(intentCalls()).toHaveLength(1);

    // The intent settles: the rows unmount for the
    // card panel — and still no second intent was
    // created. The starting state does NOT leave
    // with the intent (BUG-398 follow-up): it lives
    // until the element reports ready, and the panel
    // stands on that same line while it loads.
    await act(async () => {
      resolveIntent({
        ok: true,
        json: async () => ({
          clientSecret: "pi_test_secret",
          intentId: "pi_test_123",
          publishableKey: "pk_test_throwaway",
        }),
      });
    });
    expect(intentCalls()).toHaveLength(1);
    expect(methodRows()).toHaveLength(0);
    expect(container.textContent).toContain(PAYMENT_STARTING_LINE);
    expect(container.textContent).not.toContain("Loading the card panel...");
  });

  it("one tap on the Revolut Pay row shows its starting state at once, and the Card row keeps its label", async () => {
    renderPage();
    const email = container.querySelector<HTMLInputElement>('input[type="email"]');
    const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!email || !consent) throw new Error("expected the email field and the consent tick");
    act(() => {
      setInputValue(email, "buyer@example.co.uk");
      consent.click();
    });

    const [cardRow, revolutRow] = methodRows();
    if (!cardRow || !revolutRow) throw new Error("expected both method rows");
    act(() => {
      revolutRow.click();
    });
    expect(intentCalls()).toHaveLength(1);
    expect(revolutRow.textContent).toContain(PAYMENT_STARTING_LINE);
    expect(revolutRow.disabled).toBe(true);
    expect(cardRow.disabled).toBe(true);
    expect(cardRow.textContent).toContain("Card");

    await act(async () => {
      resolveIntent({
        ok: true,
        json: async () => ({
          clientSecret: "pi_test_secret",
          intentId: "pi_test_123",
          publishableKey: "pk_test_throwaway",
        }),
      });
    });
    expect(intentCalls()).toHaveLength(1);
    expect(methodRows()).toHaveLength(0);
  });

  it("one tap on Pay shows its starting state at once, and the rows go disabled with it", async () => {
    renderPage();
    const email = container.querySelector<HTMLInputElement>('input[type="email"]');
    const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (!email || !consent) throw new Error("expected the email field and the consent tick");
    act(() => {
      setInputValue(email, "buyer@example.co.uk");
      consent.click();
    });

    const pay = payButton();
    const [cardRow, revolutRow] = methodRows();
    if (!cardRow || !revolutRow) throw new Error("expected both method rows");
    act(() => {
      pay.click();
    });
    expect(intentCalls()).toHaveLength(1);
    expect(pay.textContent).toContain(PAYMENT_STARTING_LINE);
    expect(pay.disabled).toBe(true);
    expect(cardRow.disabled).toBe(true);
    expect(revolutRow.disabled).toBe(true);

    await act(async () => {
      resolveIntent({
        ok: true,
        json: async () => ({
          clientSecret: "pi_test_secret",
          intentId: "pi_test_123",
          publishableKey: "pk_test_throwaway",
        }),
      });
    });
    expect(intentCalls()).toHaveLength(1);
    expect(methodRows()).toHaveLength(0);
  });

  describe("element-ready follow-up — starting lives until the element is ready", () => {
    beforeEach(() => {
      stripeTestState.onReady = null;
      stripeTestState.onLoadError = null;
      stripeTestState.stripe = null;
    });

    function fillEmailAndTick() {
      const email = container.querySelector<HTMLInputElement>('input[type="email"]');
      const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!email || !consent) throw new Error("expected the email field and the consent tick");
      act(() => {
        setInputValue(email, "buyer@example.co.uk");
        consent.click();
      });
    }

    async function resolveIntentOk(publishableKey = "pk_test_throwaway") {
      await act(async () => {
        resolveIntent({
          ok: true,
          json: async () => ({
            clientSecret: "pi_test_secret",
            intentId: "pi_test_123",
            publishableKey,
          }),
        });
      });
    }

    it("after the intent resolves, the panel still reads Starting… and its Pay stays disabled until the element reports ready", async () => {
      renderPage();
      fillEmailAndTick();
      const [cardRow] = methodRows();
      if (!cardRow) throw new Error("expected the Card row");
      act(() => {
        cardRow.click();
      });
      expect(cardRow.textContent).toContain(PAYMENT_STARTING_LINE);
      // The provider has loaded (stripe resolved) but
      // the element has not reported ready — the
      // video's window: skeleton, no fields yet.
      stripeTestState.stripe = { fakeStripe: true };
      await resolveIntentOk();
      expect(intentCalls()).toHaveLength(1);
      expect(methodRows()).toHaveLength(0);
      // The starting state lives on: the panel's Pay
      // button reads it and stays disabled, and the
      // panel says so — until onReady fires.
      const pay = payButton();
      expect(pay.textContent).toContain(PAYMENT_STARTING_LINE);
      expect(pay.disabled).toBe(true);
      expect(container.textContent).toContain(PAYMENT_STARTING_LINE);
      expect(stripeTestState.onReady).not.toBeNull();
    });

    it("the element-ready event clears Starting… and the panel's Pay stands enabled with its label", async () => {
      renderPage();
      fillEmailAndTick();
      const [cardRow] = methodRows();
      if (!cardRow) throw new Error("expected the Card row");
      act(() => {
        cardRow.click();
      });
      stripeTestState.stripe = { fakeStripe: true };
      await resolveIntentOk();
      const pay = payButton();
      expect(pay.textContent).toContain(PAYMENT_STARTING_LINE);
      expect(pay.disabled).toBe(true);
      // The element reports ready: the fields are on
      // screen now, so the starting state leaves.
      // (The mocked element renders no fields, so
      // readiness here is the Pay button standing
      // enabled with its label and the line gone.)
      act(() => {
        stripeTestState.onReady?.();
      });
      expect(pay.textContent).toContain("Pay £4.99");
      expect(pay.disabled).toBe(false);
      expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
    });

    it("an intent failure clears Starting… at once — the rows come back, nothing sticks", async () => {
      renderPage();
      fillEmailAndTick();
      const [cardRow] = methodRows();
      if (!cardRow) throw new Error("expected the Card row");
      act(() => {
        cardRow.click();
      });
      expect(cardRow.textContent).toContain(PAYMENT_STARTING_LINE);
      await act(async () => {
        resolveIntent({
          ok: false,
          json: async () => ({ error: "start_failed" }),
        });
      });
      expect(intentCalls()).toHaveLength(1);
      expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
      expect(container.textContent).toContain(PAYMENT_START_FAILED_LINE);
      expect(methodRows()).toHaveLength(2);
      const [cardAgain, revolutAgain] = methodRows();
      expect(cardAgain?.disabled).toBe(false);
      expect(revolutAgain?.disabled).toBe(false);
      expect(payButton().disabled).toBe(false);
    });

    it("retiring the payment before the element is ready clears Starting… — the rows come back, nothing sticks", async () => {
      renderPage();
      fillEmailAndTick();
      const [cardRow] = methodRows();
      if (!cardRow) throw new Error("expected the Card row");
      act(() => {
        cardRow.click();
      });
      stripeTestState.stripe = { fakeStripe: true };
      await resolveIntentOk();
      expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
      // The buyer edits the delivery email while the
      // element still loads: the payment stops
      // counting, the panel unmounts, and no ready
      // event can ever come — so the starting state
      // must clear here, or the rows would stand
      // disabled on "Starting…" with no way back.
      const email = container.querySelector<HTMLInputElement>('input[type="email"]');
      if (!email) throw new Error("expected the email field");
      act(() => {
        setInputValue(email, "someone-else@example.co.uk");
      });
      expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
      expect(methodRows()).toHaveLength(2);
      const [cardAgain, revolutAgain] = methodRows();
      expect(cardAgain?.disabled).toBe(false);
      expect(revolutAgain?.disabled).toBe(false);
      expect(payButton().disabled).toBe(false);
    });

    it("a Stripe load failure clears Starting… too, and the retry starts it again until the element is ready", async () => {
      renderPage();
      fillEmailAndTick();
      // The load fails for this payment's key only —
      // the key is distinct, so the per-key promise
      // cache cannot hand back an earlier success.
      vi.mocked(loadStripe).mockResolvedValueOnce(null as unknown as Stripe);
      const [cardRow] = methodRows();
      if (!cardRow) throw new Error("expected the Card row");
      act(() => {
        cardRow.click();
      });
      await resolveIntentOk("pk_test_stripe_load_fails");
      await act(async () => {});
      expect(intentCalls()).toHaveLength(1);
      expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
      expect(container.textContent).toContain(PAYMENT_CARD_LOAD_FAILED_LINE);
      const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        button.textContent?.includes("Try again"),
      );
      if (!retry) throw new Error("expected the Try again button");
      expect(retry.disabled).toBe(false);
      // The retry reloads the element: the starting
      // state stands again until it reports ready.
      stripeTestState.stripe = { fakeStripe: true };
      act(() => {
        retry.click();
      });
      await act(async () => {});
      const pay = payButton();
      expect(pay.textContent).toContain(PAYMENT_STARTING_LINE);
      expect(pay.disabled).toBe(true);
      act(() => {
        stripeTestState.onReady?.();
      });
      expect(pay.textContent).toContain("Pay £4.99");
      expect(pay.disabled).toBe(false);
      expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
    });

    describe("element load-error wiring — the next collapse names itself", () => {
      // BUG-398 (4 Dec 2026): the panel can drop
      // back to the rows with no error shown — the
      // founder's video — and no channel could name
      // the cause: Sentry is not wired, and the
      // PaymentElement's onLoadError was not wired
      // either (the open gap from 28 Nov). This wires
      // the reporting, so the next collapse records
      // its own error instead of failing silently.
      // It does NOT explain or fix that collapse —
      // its cause is still unknown.

      function pageErrorBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return fetchMock.mock.calls
          .filter(([url]) => url === "/api/events")
          .map(([, init]) => {
            const body = (init as { body?: unknown } | undefined)?.body;
            return JSON.parse(String(body ?? "{}")) as Record<string, unknown>;
          })
          .filter((body) => body.event === "page_error");
      }

      function tryAgainButton(): HTMLButtonElement {
        const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
          button.textContent?.includes("Try again"),
        );
        if (!retry) throw new Error("expected the Try again button");
        return retry;
      }

      it("an element load error renders the failed UI, clears Starting…, and records a page_error naming the element", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk("pk_test_element_load_fails");
        await act(async () => {});
        // The element is mounted and its load-error
        // handler is wired — the wiring itself is the
        // first assert: on unfixed code the mock never
        // captures it.
        expect(stripeTestState.onLoadError).not.toBeNull();
        expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
        // The element fails to load: the provider's
        // own load error, not a script failure.
        act(() => {
          stripeTestState.onLoadError?.({
            elementType: "payment",
            error: { message: "Failed to load the Payment Element", code: "load_error" },
          });
        });
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
        expect(container.textContent).toContain(PAYMENT_CARD_LOAD_FAILED_LINE);
        const retry = tryAgainButton();
        expect(retry.disabled).toBe(false);
        // The panel stands on the failed UI, not back
        // on the rows — the payment stands, and the
        // retry is against it.
        expect(methodRows()).toHaveLength(0);
        expect(intentCalls()).toHaveLength(1);
        // And the failure is recorded, named as an
        // element load error — distinguishable from
        // the /search/home "Script error." records
        // (BUG-416): a spaceless class (the server
        // stores nothing with whitespace as a name),
        // on the /report route.
        const beacons = pageErrorBeacons();
        expect(beacons).toHaveLength(2);
        expect(beacons[0]?.error_name).toBe("PaymentElementLoadError");
        expect(beacons[0]?.error_message).toContain("Failed to load the Payment Element");
        // BUG-398 Gen-2: the load error clears
        // starting while the payment stands and the
        // element never reported ready, so Tripwire A
        // records that clearing too — stripeFailed
        // true names it as the known load-error
        // clearing, not the mystery collapse.
        expect(beacons[1]?.error_name).toBe("PaymentStartClearedUnready");
        expect(String(beacons[1]?.error_message ?? "")).toContain("stripeFailed=true");
      });

      it("Try again after a load error stands starting again until onReady, against the same payment", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk("pk_test_element_load_retry");
        await act(async () => {});
        expect(stripeTestState.onLoadError).not.toBeNull();
        act(() => {
          stripeTestState.onLoadError?.({
            elementType: "payment",
            error: { message: "Failed to load the Payment Element", code: "load_error" },
          });
        });
        expect(container.textContent).toContain(PAYMENT_CARD_LOAD_FAILED_LINE);
        act(() => {
          tryAgainButton().click();
        });
        await act(async () => {});
        // The retry stands starting again until the
        // fresh element reports ready — and no second
        // intent was created: the retry re-mounts
        // against the same payment.
        expect(intentCalls()).toHaveLength(1);
        const pay = payButton();
        expect(pay.textContent).toContain(PAYMENT_STARTING_LINE);
        expect(pay.disabled).toBe(true);
        act(() => {
          stripeTestState.onReady?.();
        });
        expect(pay.textContent).toContain("Pay £4.99");
        expect(pay.disabled).toBe(false);
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
      });
    });

    describe("panel-unmount diagnostic — the collapse records itself (BUG-398 Option A)", () => {
      // BUG-398 Option A (4 Dec 2026, founder's choice):
      // diagnose first. The collapse leaves no trace in
      // any channel — onLoadError never fires, no
      // page_error is recorded, Stripe records no error
      // — so the panel records the collapse itself: when
      // it unmounts while a start is in progress, one
      // page_error carries a snapshot of the render
      // inputs at that moment. The snapshot is booleans
      // and counts only — never the email, the postcode
      // or the address (the journey rule,
      // lib/journey-events.ts). Silent: no UI change,
      // no retry, no behaviour change.
      //
      // jsdom cannot reproduce the Stripe-internal race
      // itself, so the collapse is simulated the one way
      // the page can unmount its panel while starting:
      // the buyer edits the delivery email while the
      // element still loads, retiring the payment. The
      // snapshot then names THAT cause
      // (startedEmailMatch=false); the mystery collapse
      // is the one where everything still matches. The
      // tests prove the mechanism — one event, the right
      // fields, none on a clean mount — not the cause.

      function pageErrorBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return fetchMock.mock.calls
          .filter(([url]) => url === "/api/events")
          .map(([, init]) => {
            const body = (init as { body?: unknown } | undefined)?.body;
            return JSON.parse(String(body ?? "{}")) as Record<string, unknown>;
          })
          .filter((body) => body.event === "page_error");
      }

      function emailInput(): HTMLInputElement {
        const email = container.querySelector<HTMLInputElement>('input[type="email"]');
        if (!email) throw new Error("expected the email field");
        return email;
      }

      it("a collapse while starting records exactly one diagnostic page_error with the render snapshot", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
        // Nothing recorded yet: the panel mounted and
        // the start is in progress — no collapse.
        expect(pageErrorBeacons()).toHaveLength(0);
        // The buyer edits the delivery email while the
        // element still loads: the payment stops
        // counting, the panel unmounts back to the
        // rows — the collapse — and the starting state
        // clears through the retirement guard.
        act(() => {
          setInputValue(emailInput(), "someone-else@example.co.uk");
        });
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
        expect(methodRows()).toHaveLength(2);
        const beacons = pageErrorBeacons();
        expect(beacons).toHaveLength(1);
        expect(beacons[0]?.error_name).toBe("PaymentPanelUnmountDiagnostic");
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("activeIntent=null");
        expect(message).toContain("stripePromise=ok");
        expect(message).toContain("emailValid=true");
        expect(message).toContain("consentAt=present");
        expect(message).toContain("started=present");
        expect(message).toContain("startedEmailMatch=false");
        expect(message).toContain("startedConsentMatch=true");
        expect(message).toContain("elementKey=present");
        expect(message).toContain("attempt=1");
        // Re-renders while the panel stands unmounted
        // record nothing more — one event per attempt.
        await act(async () => {});
        expect(pageErrorBeacons()).toHaveLength(1);
      });

      it("restoring the original email after a collapse re-mounts the panel against the same payment — no second intent, no second diagnostic", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        act(() => {
          setInputValue(emailInput(), "someone-else@example.co.uk");
        });
        expect(methodRows()).toHaveLength(2);
        expect(pageErrorBeacons()).toHaveLength(1);
        expect(intentCalls()).toHaveLength(1);
        // The buyer re-enters the email the payment was
        // created for: the payment counts again, the
        // panel re-mounts against it — the second tap's
        // shape, where the form opened against the SAME
        // payment (self-test tap 2) — and no second
        // intent is created, no second diagnostic
        // recorded.
        act(() => {
          setInputValue(emailInput(), "buyer@example.co.uk");
        });
        expect(methodRows()).toHaveLength(0);
        expect(intentCalls()).toHaveLength(1);
        expect(pageErrorBeacons()).toHaveLength(1);
        expect(payButton().textContent).toContain("Pay £4.99");
        expect(payButton().disabled).toBe(false);
      });

      it("a normal mount records no diagnostic — the panel mounts and reports ready with no page_error", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        expect(methodRows()).toHaveLength(0);
        act(() => {
          stripeTestState.onReady?.();
        });
        expect(payButton().textContent).toContain("Pay £4.99");
        expect(pageErrorBeacons()).toHaveLength(0);
      });

      it("a second start after the first completes records no diagnostic", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        act(() => {
          stripeTestState.onReady?.();
        });
        expect(pageErrorBeacons()).toHaveLength(0);
        expect(intentCalls()).toHaveLength(1);
        // The buyer unticks and re-ticks, then taps
        // again: a fresh payment, a fresh attempt — the
        // second start mounts cleanly and records
        // nothing. (The mocked intent answers the same
        // deferred promise a second time, as a fresh
        // answer would.)
        const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!consent) throw new Error("expected the consent tick");
        act(() => {
          consent.click();
        });
        act(() => {
          consent.click();
        });
        const [cardAgain] = methodRows();
        if (!cardAgain) throw new Error("expected the Card row back");
        act(() => {
          cardAgain.click();
        });
        await act(async () => {});
        expect(intentCalls()).toHaveLength(2);
        expect(methodRows()).toHaveLength(0);
        expect(pageErrorBeacons()).toHaveLength(0);
      });
    });

    describe("starting cleared unready — the collapse records itself (BUG-398 Gen-2 Tripwire A)", () => {
      // BUG-398 Gen-2 (4 Dec 2026): Gen-1 proved the
      // collapse never crosses its tripwire — no code
      // path nulls the payment or the provider promise
      // while starting stands. So the collapse must
      // clear starting some other way, and Tripwire A
      // watches exactly that: starting transitioning
      // true to false while the payment stands, the
      // intent fetch settled, and the element never
      // reported ready. The snapshot carries booleans
      // and counts only — never the email, the
      // postcode or the address (the journey rule,
      // lib/journey-events.ts) — and its stripeFailed
      // flag names which clearing this was: the known
      // watcher and load-error clearings carry it
      // true, the mystery collapse carries it false.
      //
      // jsdom cannot reproduce the provider-internal
      // race itself, so the positive test drives the
      // tripwire through the one clearer the harness
      // can produce while the payment stands and
      // ready never fired — the element load error.
      // The stripeFailed=false case is the production
      // mystery itself: no in-component clearer
      // produces it (every clearer that keeps the
      // payment standing either reports ready or sets
      // stripeFailed), which is why Gen-2 watches for
      // it live. The tests prove the mechanism — one
      // event, the right fields, none on the paths
      // that must stay silent — not the cause.

      function pageErrorBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return fetchMock.mock.calls
          .filter(([url]) => url === "/api/events")
          .map(([, init]) => {
            const body = (init as { body?: unknown } | undefined)?.body;
            return JSON.parse(String(body ?? "{}")) as Record<string, unknown>;
          })
          .filter((body) => body.event === "page_error");
      }

      function clearedUnreadyBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return pageErrorBeacons().filter(
          (body) => body.error_name === "PaymentStartClearedUnready",
        );
      }

      function fillEmailAndTick() {
        const email = container.querySelector<HTMLInputElement>('input[type="email"]');
        const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!email || !consent) throw new Error("expected the email field and the consent tick");
        act(() => {
          setInputValue(email, "buyer@example.co.uk");
          consent.click();
        });
      }

      async function resolveIntentOk(publishableKey = "pk_test_throwaway") {
        await act(async () => {
          resolveIntent({
            ok: true,
            json: async () => ({
              clientSecret: "pi_test_secret",
              intentId: "pi_test_123",
              publishableKey,
            }),
          });
        });
      }

      function emailInput(): HTMLInputElement {
        const email = container.querySelector<HTMLInputElement>('input[type="email"]');
        if (!email) throw new Error("expected the email field");
        return email;
      }

      it("starting clearing on an element load error records exactly one unready-clearing page_error with the snapshot", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        await act(async () => {});
        expect(stripeTestState.onLoadError).not.toBeNull();
        expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
        // Nothing recorded yet: the payment stands and
        // starting stands with it — no clearing.
        expect(clearedUnreadyBeacons()).toHaveLength(0);
        // The element fails to load: the provider's own
        // load error clears starting while the payment
        // stands and the element never reported ready —
        // the tripwire's shape, with stripeFailed true
        // naming the known clearing.
        act(() => {
          stripeTestState.onLoadError?.({
            elementType: "payment",
            error: { message: "Failed to load the Payment Element", code: "load_error" },
          });
        });
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
        const beacons = clearedUnreadyBeacons();
        expect(beacons).toHaveLength(1);
        expect(beacons[0]?.error_name).toBe("PaymentStartClearedUnready");
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("activeIntent=present");
        expect(message).toContain("stripePromise=ok");
        expect(message).toContain("elementKey=present");
        expect(message).toContain("attempt=1");
        expect(message).toContain("stripeFailed=true");
        expect(message).toContain("readyFired=false");
        expect(message).toContain("mount=1");
        // The load error's own record stands beside
        // it — two records, each naming its own
        // clearing — and re-renders record nothing
        // more: one event per attempt.
        expect(pageErrorBeacons()).toHaveLength(2);
        await act(async () => {});
        expect(clearedUnreadyBeacons()).toHaveLength(1);
      });

      it("onReady clearing starting records nothing — the normal success path stays silent", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
        act(() => {
          stripeTestState.onReady?.();
        });
        expect(payButton().textContent).toContain("Pay £4.99");
        expect(clearedUnreadyBeacons()).toHaveLength(0);
        expect(pageErrorBeacons()).toHaveLength(0);
      });

      it("a buyer retiring the payment by editing the email records no unready clearing — the clearing happened while the payment was retired", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
        act(() => {
          setInputValue(emailInput(), "someone-else@example.co.uk");
        });
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
        expect(methodRows()).toHaveLength(2);
        // The retirement is Gen-1's record, not this
        // tripwire's: starting cleared while the
        // payment was retired, so Tripwire A stays
        // silent.
        expect(clearedUnreadyBeacons()).toHaveLength(0);
        const beacons = pageErrorBeacons();
        expect(beacons).toHaveLength(1);
        expect(beacons[0]?.error_name).toBe("PaymentPanelUnmountDiagnostic");
      });

      it("a failed start records no unready clearing — no payment stands", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        expect(cardRow.textContent).toContain(PAYMENT_STARTING_LINE);
        await act(async () => {
          resolveIntent({
            ok: false,
            json: async () => ({ error: "start_failed" }),
          });
        });
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
        expect(container.textContent).toContain(PAYMENT_START_FAILED_LINE);
        expect(methodRows()).toHaveLength(2);
        expect(clearedUnreadyBeacons()).toHaveLength(0);
        expect(pageErrorBeacons()).toHaveLength(0);
      });
    });

    describe("page remounted — the remount records itself (BUG-398 Gen-2 Tripwire B)", () => {
      // BUG-398 Gen-2 (4 Dec 2026): the second place
      // Gen-1 cannot see. A remount rebuilds the page
      // with fresh state — starting false, no payment
      // standing in state — so the rows render and the
      // Gen-1 effect, which only fires while starting
      // stands, never runs. The module mount count and
      // the started flag name it: a mount that finds a
      // payment was already started in this page load
      // is a remount after a start. The flag is
      // consumed on the record, so it fires once per
      // remount; a first mount finds no payment and
      // records nothing, and a full page reload resets
      // the module state, so a reload cannot
      // false-fire this. The snapshot carries counts
      // only — the attempt the payment was started
      // under, and the mount count.
      //
      // jsdom mounts the page on demand, so the
      // remount is driven directly: swap the
      // container and the root, the way a page
      // navigation rebuilds the page — a root that
      // has been unmounted cannot render again. The
      // module diagnostic state (mount count, started
      // flag) is what survives it, as on a real
      // remount.

      function remountPage() {
        act(() => {
          root.unmount();
        });
        container.remove();
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        renderPage();
      }

      function pageErrorBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return fetchMock.mock.calls
          .filter(([url]) => url === "/api/events")
          .map(([, init]) => {
            const body = (init as { body?: unknown } | undefined)?.body;
            return JSON.parse(String(body ?? "{}")) as Record<string, unknown>;
          })
          .filter((body) => body.event === "page_error");
      }

      function remountedBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return pageErrorBeacons().filter((body) => body.error_name === "PaymentPageRemounted");
      }

      function fillEmailAndTick() {
        const email = container.querySelector<HTMLInputElement>('input[type="email"]');
        const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!email || !consent) throw new Error("expected the email field and the consent tick");
        act(() => {
          setInputValue(email, "buyer@example.co.uk");
          consent.click();
        });
      }

      async function resolveIntentOk(publishableKey = "pk_test_throwaway") {
        await act(async () => {
          resolveIntent({
            ok: true,
            json: async () => ({
              clientSecret: "pi_test_secret",
              intentId: "pi_test_123",
              publishableKey,
            }),
          });
        });
      }

      it("a remount after a payment started records exactly one remount page_error", async () => {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        expect(methodRows()).toHaveLength(0);
        expect(remountedBeacons()).toHaveLength(0);
        // The page unmounts and mounts again with the
        // payment already started in this page load.
        remountPage();
        const beacons = remountedBeacons();
        expect(beacons).toHaveLength(1);
        expect(beacons[0]?.error_name).toBe("PaymentPageRemounted");
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("attempt=1");
        expect(message).toContain("mount=2");
        // The remount is the only record — neither
        // Gen-1 nor Tripwire A fires on a remount —
        // and the flag is consumed, so a further
        // remount without a new start records nothing
        // more.
        expect(pageErrorBeacons()).toHaveLength(1);
        remountPage();
        expect(remountedBeacons()).toHaveLength(1);
      });

      it("a remount with no payment started records nothing", async () => {
        renderPage();
        expect(remountedBeacons()).toHaveLength(0);
        remountPage();
        expect(remountedBeacons()).toHaveLength(0);
      });
    });

    describe("five-second snapshot — the watchdog records the element's state on every start (BUG-398 Gen-3b)", () => {
      // BUG-398 Gen-3b (4 Dec 2026): the Gen-3
      // watchdog only recorded where the element
      // never reported ready — and it never fired,
      // which is itself consistent with ready
      // firing and the panel vanishing afterwards.
      // So the snapshot is unconditional now: five
      // seconds after a payment stands, the record
      // is made on every start, ready or not, and
      // its own fields say whether ready fired.
      // The snapshot names where the first mount
      // stopped — whether the loader began, whether
      // a load error or a first change fired,
      // whether the provider promise resolved,
      // whether an element iframe exists in the
      // document — with booleans and counts only,
      // never the email, the postcode or the
      // address (the journey rule,
      // lib/journey-events.ts).
      //
      // The five-second wait is driven with fake
      // timers, so no case sleeps for real: the
      // describe fakes setTimeout/clearTimeout only
      // (vi.useFakeTimers with the defaults would
      // also fake Date — harmless here, but nothing
      // in these cases needs it). The watchdog's own
      // clock is performance.now, which fake timers
      // leave real, so the timeline offsets stay
      // real millisecond counts.
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      function pageErrorBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return fetchMock.mock.calls
          .filter(([url]) => url === "/api/events")
          .map(([, init]) => {
            const body = (init as { body?: unknown } | undefined)?.body;
            return JSON.parse(String(body ?? "{}")) as Record<string, unknown>;
          })
          .filter((body) => body.event === "page_error");
      }

      function snapshotBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return pageErrorBeacons().filter(
          (body) => body.error_name === "PaymentElementFiveSecondSnapshot",
        );
      }

      function loadErrorBeacons(): { error_name?: unknown; error_message?: unknown }[] {
        return pageErrorBeacons().filter((body) => body.error_name === "PaymentElementLoadError");
      }

      function fillEmailAndTick() {
        const email = container.querySelector<HTMLInputElement>('input[type="email"]');
        const consent = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (!email || !consent) throw new Error("expected the email field and the consent tick");
        act(() => {
          setInputValue(email, "buyer@example.co.uk");
          consent.click();
        });
      }

      async function resolveIntentOk(publishableKey = "pk_test_throwaway") {
        await act(async () => {
          resolveIntent({
            ok: true,
            json: async () => ({
              clientSecret: "pi_test_secret",
              intentId: "pi_test_123",
              publishableKey,
            }),
          });
        });
      }

      async function startPayment() {
        renderPage();
        fillEmailAndTick();
        const [cardRow] = methodRows();
        if (!cardRow) throw new Error("expected the Card row");
        act(() => {
          cardRow.click();
        });
        stripeTestState.stripe = { fakeStripe: true };
        await resolveIntentOk();
        await act(async () => {});
        expect(payButton().textContent).toContain(PAYMENT_STARTING_LINE);
      }

      function advanceWatchdog() {
        act(() => {
          vi.advanceTimersByTime(5000);
        });
      }

      it("a start whose element never reports ready records exactly one snapshot page_error with the snapshot", async () => {
        await startPayment();
        // Nothing recorded yet: the five seconds
        // have not passed, and the element may still
        // report ready.
        expect(snapshotBeacons()).toHaveLength(0);
        advanceWatchdog();
        const beacons = snapshotBeacons();
        expect(beacons).toHaveLength(1);
        expect(beacons[0]?.error_name).toBe("PaymentElementFiveSecondSnapshot");
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("loaderStarted=false");
        expect(message).toContain("loaderMs=-");
        expect(message).toContain("loadErrorFired=false");
        expect(message).toContain("changeFired=false");
        expect(message).toContain("readyFired=false");
        expect(message).toContain("readyMs=-");
        expect(message).toContain("stripeResolved=true");
        expect(message).toContain("stripeFailed=false");
        // jsdom mounts no provider iframe: the
        // snapshot names its absence, as live it
        // would name its presence.
        expect(message).toContain("iframePresent=false");
        expect(message).toContain("panelMounted=true");
        expect(message).toContain("attempt=1");
        expect(message).toContain("mount=1");
        expect(message).toContain("stripeScriptPresent=false");
        // The journey message cap is 300 characters.
        expect(message.length).toBeLessThanOrEqual(300);
        // One record per attempt: a further five
        // seconds records nothing more.
        advanceWatchdog();
        expect(snapshotBeacons()).toHaveLength(1);
      });

      it("a loader that starts without ready records the loader's offset", async () => {
        await startPayment();
        act(() => {
          stripeTestState.onLoaderStart?.({ elementType: "payment" });
        });
        advanceWatchdog();
        const beacons = snapshotBeacons();
        expect(beacons).toHaveLength(1);
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("loaderStarted=true");
        expect(message).toMatch(/loaderMs=\d+/);
        expect(message).toContain("loadErrorFired=false");
        expect(message).toContain("changeFired=false");
      });

      it("a first change without ready records the change's offset", async () => {
        await startPayment();
        act(() => {
          stripeTestState.onChange?.({ complete: false });
        });
        advanceWatchdog();
        const beacons = snapshotBeacons();
        expect(beacons).toHaveLength(1);
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("loaderStarted=false");
        expect(message).toContain("changeFired=true");
        expect(message).toMatch(/changeMs=\d+/);
      });

      it("onReady firing still records exactly one snapshot — the normal success path is no longer silent", async () => {
        await startPayment();
        act(() => {
          stripeTestState.onReady?.();
        });
        expect(payButton().textContent).toContain("Pay £4.99");
        // Nothing recorded yet: the five seconds
        // have not passed since the last re-arm.
        expect(snapshotBeacons()).toHaveLength(0);
        advanceWatchdog();
        const beacons = snapshotBeacons();
        expect(beacons).toHaveLength(1);
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("readyFired=true");
        expect(message).toMatch(/readyMs=\d+/);
        expect(message).toContain("panelMounted=true");
        // One record per attempt: a further five
        // seconds records nothing more.
        advanceWatchdog();
        expect(snapshotBeacons()).toHaveLength(1);
        expect(pageErrorBeacons()).toHaveLength(1);
      });

      it("no start at all records nothing", async () => {
        renderPage();
        advanceWatchdog();
        expect(snapshotBeacons()).toHaveLength(0);
        expect(pageErrorBeacons()).toHaveLength(0);
      });

      it("a start whose element reports a load error still records one snapshot page_error with the load error named", async () => {
        await startPayment();
        act(() => {
          stripeTestState.onLoadError?.({
            elementType: "payment",
            error: { message: "Failed to load the Payment Element", code: "load_error" },
          });
        });
        expect(container.textContent).not.toContain(PAYMENT_STARTING_LINE);
        // The load error's own record stands, and
        // the unready clearing beside it — both
        // before the watchdog fires.
        expect(loadErrorBeacons()).toHaveLength(1);
        advanceWatchdog();
        const beacons = snapshotBeacons();
        expect(beacons).toHaveLength(1);
        const message = String(beacons[0]?.error_message ?? "");
        expect(message).toContain("loadErrorFired=true");
        expect(message).toMatch(/loadErrMs=\d+/);
        expect(message).toContain("stripeFailed=true");
        // The load error's record is unaffected by
        // the watchdog firing beside it.
        expect(loadErrorBeacons()).toHaveLength(1);
      });
    });
  });
});
