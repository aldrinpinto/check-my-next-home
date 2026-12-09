// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import Calculators from "../components/Calculators";
import { MORTGAGE_SMALL_PRINT, STAMP_DUTY_SMALL_PRINT } from "../lib/calculators";

// React 19's act() needs the test environment flag in
// this file's jsdom worker (the repo has no shared
// vitest setup file).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The result panel (founder ruling, 9 Dec 2026): the
// calculated answer is a distinct panel directly under
// its button, with the figure as the headline — so it
// reads as the button's answer, never as body text. The
// wording is identical (the full sentence verbatim
// underneath the headline), the maths untouched. The
// disclaimers and the stamp duty source link sit in the
// small-print footnote block. Rendered with clicks, so
// this file is jsdom — the static-markup tests in
// tests/calculators.test.ts cannot press Calculate.

describe("calculators — the result panel (founder ruling, 9 Dec 2026)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function render(props: Parameters<typeof Calculators>[0]) {
    act(() => {
      root.render(createElement(Calculators, props));
    });
  }

  function card(name: string): Element {
    const cards = [...container.querySelectorAll(".calculator-card")];
    const found = cards.find((element) => element.textContent?.includes(name));
    if (!found) throw new Error(`no card named ${name}`);
    return found;
  }

  function clickButton(scope: Element, label: string) {
    const button = [...scope.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === label,
    );
    if (!button) throw new Error(`no button named ${label}`);
    act(() => {
      button.click();
    });
  }

  it("the mortgage answer is a panel with the monthly figure as its headline, the sentence verbatim beneath", () => {
    // The founder's screenshot figures: £67,200 price,
    // 25% deposit, 4.5% over 25 years.
    render({ lastSalePrice: 67200, nation: "england" });
    const mortgage = card("Mortgage calculator");
    expect(mortgage.querySelector(".calculator-card__result-panel")).toBeNull();
    clickButton(mortgage, "Calculate monthly payment");
    const panel = mortgage.querySelector(".calculator-card__result-panel");
    expect(panel).not.toBeNull();
    expect(panel?.querySelector(".calculator-card__result-figure")?.textContent).toBe(
      "£280.14 a month",
    );
    expect(panel?.querySelector(".calculator-card__result")?.textContent).toBe(
      "On a loan of £50,400 (£67,200 price less £16,800 deposit) at 4.5% over 25 years: £280.14 a month, repayment.",
    );
  });

  it("the stamp duty answer is a panel with the duty figure as its headline — the founder's £0 case", () => {
    // The founder's screenshot: price £67,200, "Moving
    // from our home", answer "£0 on top of the price."
    render({ lastSalePrice: 67200, nation: "england" });
    const sd = card("Stamp duty calculator");
    clickButton(sd, "Calculate stamp duty");
    const panel = sd.querySelector(".calculator-card__result-panel");
    expect(panel).not.toBeNull();
    expect(panel?.querySelector(".calculator-card__result-figure")?.textContent).toBe("£0");
    expect(panel?.querySelector(".calculator-card__result")?.textContent).toBe(
      "£0 on top of the price.",
    );
  });

  it("editing an input clears the whole panel, not just the sentence (G4)", () => {
    render({ lastSalePrice: 67200, nation: "england" });
    const mortgage = card("Mortgage calculator");
    clickButton(mortgage, "Calculate monthly payment");
    expect(mortgage.querySelector(".calculator-card__result-panel")).not.toBeNull();
    const price = container.querySelector("#calc-price") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")
      ?.set as (value: string) => void;
    act(() => {
      setter.call(price, "67201");
      price.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(mortgage.querySelector(".calculator-card__result-panel")).toBeNull();
    expect(mortgage.querySelector(".calculator-card__result")).toBeNull();
  });

  it("the disclaimers and the stamp duty source link sit in the small-print footnote block", () => {
    render({ lastSalePrice: 67200, nation: "england" });
    const mortgage = card("Mortgage calculator");
    const sd = card("Stamp duty calculator");
    const mortgageSmall = [...mortgage.querySelectorAll(".calculator-card__small")];
    expect(mortgageSmall.some((element) => element.textContent === MORTGAGE_SMALL_PRINT)).toBe(
      true,
    );
    const sdSmall = [...sd.querySelectorAll(".calculator-card__small")];
    expect(sdSmall.some((element) => element.textContent === STAMP_DUTY_SMALL_PRINT)).toBe(true);
    // The source link is inside a small-print paragraph
    // too — the whole footnote block reads as one
    // small-print area, not body text with a link.
    const link = sd.querySelector('a[href="https://www.gov.uk/stamp-duty-land-tax"]');
    expect(link).not.toBeNull();
    expect(link?.closest(".calculator-card__small")).not.toBeNull();
    expect(link?.textContent).toBe("England & Northern Ireland rates from 1 April 2025 — GOV.UK");
  });
});
