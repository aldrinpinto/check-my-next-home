import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// BUG-293 follow-up (14 Dec 2026) — the regression pin.
// BUG-293 itself closed 13 Dec 2026 as a false alarm:
// the house animation runs for a normal-motion visitor;
// the static screenshots came from the proof browser's
// reduced-motion setting. The real 25 Nov 2026 defect
// was a source merge: the house rule's "animation"
// shorthand shared its selector list with the
// reduced-motion "animation: none", and the build step
// merged them into "animation: none" for everyone. This
// pin reads app/globals.css the way the look-feel kit
// does — the build minifies this file verbatim into the
// served chunk (verified against the served CSS, 13 Dec
// 2026), so a re-introduction here is a re-introduction
// in the served build. The D44 global rule
// (prefers-reduced-motion: reduce, *, *::before,
// *::after) is out of scope: it is the designed static
// render under reduced motion, not a house rule.

const ROOT = process.cwd();
const css = readFileSync(join(ROOT, "app/globals.css"), "utf8");

const HOUSE_PARTS = ["foundations", "walls", "roof", "door", "sun"] as const;

function reducedMotionSpans(source: string): Array<{ start: number; end: number }> {
  // Every @media (prefers-reduced-motion: reduce) block,
  // brace-matched — the file carries two (the D44 global
  // rule and the checking/house calm forms).
  const spans: Array<{ start: number; end: number }> = [];
  const head = "@media (prefers-reduced-motion: reduce)";
  let from = 0;
  for (;;) {
    const start = source.indexOf(head, from);
    if (start === -1) break;
    const open = source.indexOf("{", start);
    let depth = 0;
    let i = open;
    for (; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    spans.push({ start, end: i + 1 });
    from = i + 1;
  }
  return spans;
}

function outsideReducedMotion(source: string): string {
  // The source with every reduced-motion block removed,
  // so a house "animation: none" anywhere else stands
  // out — and the shared house rule found here is the
  // longhands one, not the reduced-motion calm form.
  let out = "";
  let at = 0;
  for (const span of reducedMotionSpans(source)) {
    out += source.slice(at, span.start);
    at = span.end;
  }
  return out + source.slice(at);
}

describe("BUG-293 follow-up — house animation pins (app/globals.css)", () => {
  it("the shared house rule carries the 3.8s loop as longhands, not shorthand", () => {
    const outside = outsideReducedMotion(css);
    const rule = outside.match(
      /\.report-success__house-foundations,\s*\.report-success__house-walls,\s*\.report-success__house-roof,\s*\.report-success__house-door,\s*\.report-success__house-sun\s*\{([^}]*)\}/,
    )?.[1];
    expect(rule, "shared house rule").toBeDefined();
    expect(rule).toContain("animation-duration: 3.8s;");
    expect(rule).toContain("animation-timing-function: ease-in-out;");
    expect(rule).toContain("animation-iteration-count: infinite;");
    // No "animation" shorthand in the rule: shorthand is
    // what let the build merge it with the reduced-motion
    // "animation: none" on 25 Nov 2026.
    expect(rule).not.toMatch(/(^|;)\s*animation\s*:/);
  });

  it("the only 'animation: none' for the house classes sits inside the reduced-motion media query", () => {
    const spans = reducedMotionSpans(css);
    expect(spans.length).toBeGreaterThan(0);
    const blocks = spans.map((span) => css.slice(span.start, span.end));
    // The house calm form lives in a reduced-motion block.
    expect(
      blocks.some(
        (block) =>
          block.includes(".report-success__house-foundations") &&
          block.includes("animation: none;"),
      ),
    ).toBe(true);
    // And nowhere else: outside the reduced-motion blocks,
    // no rule mentioning a house part may carry it.
    const outside = outsideReducedMotion(css);
    for (const part of HOUSE_PARTS) {
      const rules = [
        ...outside.matchAll(
          new RegExp(`[^{}]*\\.report-success__house-${part}[^{}]*\\{([^}]*)\\}`, "g"),
        ),
      ];
      expect(rules.length, `rules for house-${part}`).toBeGreaterThan(0);
      for (const rule of rules) {
        expect(rule[1], `house-${part} rule`).not.toContain("animation: none");
      }
    }
  });

  it("SuccessPreparingIndicator does not call itself a client component", () => {
    const source = readFileSync(join(ROOT, "components/SuccessPreparingIndicator.tsx"), "utf8");
    // The file carries no "use client" directive — the
    // old comment's "A client component" was false.
    expect(source).not.toMatch(/^"use client";/m);
    expect(source).not.toContain("A client component so the soft");
    expect(source).toContain('carries no "use client" directive');
  });
});
