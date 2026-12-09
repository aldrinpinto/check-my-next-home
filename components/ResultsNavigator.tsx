"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { pillTarget, type SummaryPill as SummaryPillData } from "../lib/results";
import { fireJourneyEvent } from "./JourneyBeacon";
import { SummaryPill } from "./kit";
import Tabs, { type TabItem } from "./Tabs";

// The results navigator (clickable pills, founder direction
// 9 Dec 2026): the summary strip's pills are buttons, and
// each one jumps to its factor's own section inside its
// tab — the tab switches client-side (no reload), the
// section scrolls into view and flashes once so the
// landing reads, and the tap is counted as a pill_clicked
// journey event (factor, tab, section — never the home).
//
// The mapping lives in lib/results.ts (PILL_TARGETS): every
// D75 factor has a free-page section, so a pill never lands
// on a paywall. If a section was not served in this view
// (a conditional section the bundle omitted), the jump
// lands at the top of the visible tab instead of nowhere.

function jumpToSection(sectionKey: string): void {
  if (typeof document === "undefined") return;
  const reduce =
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const behavior: ScrollBehavior = reduce ? "auto" : "smooth";
  const section = document.querySelector<HTMLElement>(`[data-section="${sectionKey}"]`);
  if (section) {
    section.scrollIntoView({ behavior, block: "start" });
    section.classList.add("results-section--flash");
    window.setTimeout(() => section.classList.remove("results-section--flash"), 1800);
    section.focus({ preventScroll: true });
    return;
  }
  const panel = document.querySelector<HTMLElement>(".tabs__panel:not([hidden])");
  panel?.scrollIntoView({ behavior, block: "start" });
}

export default function ResultsNavigator({
  pills,
  tabs,
  between,
}: {
  pills: SummaryPillData[] | null;
  tabs: TabItem[];
  // Rendered between the strip and the tabs — the results
  // page passes the D9 short form here so the strip,
  // disclaimer and tabs keep their settled order.
  between?: ReactNode;
}) {
  const [activeId, setActiveId] = useState(tabs[0]?.id ?? "family");
  // A ref, not state: the pending section is read by the
  // effect below, and clearing state inside an effect is a
  // cascading render (react-hooks/set-state-in-effect).
  const pendingSection = useRef<string | null>(null);

  // The tab switch commits first; the scroll runs in the
  // effect after, when the new panel is visible — scrolling
  // while the panel is still hidden would land nowhere.
  useEffect(() => {
    if (pendingSection.current === null) return;
    const section = pendingSection.current;
    pendingSection.current = null;
    jumpToSection(section);
  }, [activeId]);

  function goTo(label: string) {
    const target = pillTarget(label);
    if (!target) return;
    fireJourneyEvent("pill_clicked", {
      details: { pill: label, tab: target.tab, section: target.section },
    });
    if (target.tab === activeId) {
      jumpToSection(target.section);
    } else {
      pendingSection.current = target.section;
      setActiveId(target.tab);
    }
  }

  return (
    <>
      {pills && (
        <div className="results-strip" aria-label="The short version">
          {pills.map((pill) => (
            <SummaryPill
              key={pill.label}
              label={pill.label}
              figure={pill.figure}
              band={pill.band}
              mark={pill.mark}
              onSelect={() => goTo(pill.label)}
            />
          ))}
        </div>
      )}
      {between}
      <Tabs
        ariaLabel="Your check, in four parts"
        tabs={tabs}
        activeId={activeId}
        onTabChange={setActiveId}
      />
    </>
  );
}
