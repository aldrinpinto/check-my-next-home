import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// BUG-432 (8 Dec 2026) — the place page's district rows
// were unreadable on phone: BUG-318's Save button beside
// each row took ~182px of a 276px item, leaving the row
// 82px; the 58px code tile plus the row's padding ate
// all of it, so the label and the detail collapsed to a
// zero-width column (the capture run's hidden-detail
// failure on the Chelmsford place page, phone). The fix
// stacks the item below 40rem. These pins read
// app/globals.css the way the look-feel kit does.

const ROOT = process.cwd();
const css = readFileSync(join(ROOT, "app/globals.css"), "utf8");

describe("BUG-432 place rows on phone — CSS pins (app/globals.css)", () => {
  it("below 40rem the list item stacks instead of squeezing the row beside the button", () => {
    expect(css).toContain("@media (max-width: 40rem) {");
    expect(css).toContain(".district-place__item {");
    expect(css).toContain("flex-direction: column;");
    expect(css).toContain("align-items: flex-start;");
  });

  it("the stacked Save button sits below the row, inset to the row's padding", () => {
    expect(css).toContain(".district-place__item .shortlist-control {");
    expect(css).toContain("margin: 0 0 12px 16px;");
  });

  it("the desktop side-by-side row is untouched", () => {
    expect(css).toContain(".district-place__item {");
    expect(css).toContain("display: flex;");
    expect(css).toContain("align-items: center;");
    expect(css).toContain(".district-place__item .district-place__row {");
    expect(css).toContain("flex: 1 1 auto;");
  });
});
