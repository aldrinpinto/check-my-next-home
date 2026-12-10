"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";

import {
  CHECKING_ADVANCE_MS,
  CHECKING_ALMOST_THERE_LINE,
  CHECKING_ALMOST_THERE_MS,
  CHECKING_FINAL_LINE,
  CHECKING_INTRO,
  CHECKING_READY_ANNOUNCEMENT,
  CHECKING_READY_TICKER,
  CHECKING_ROWS,
  CHECKING_ROW_MS,
  CHECKING_SAFETY_SUBSTEPS,
  CHECKING_SEAL_CAPTION,
  CHECKING_START_LINE,
  CHECKING_STEP_DONE,
  CHECKING_STEP_RUNNING,
  CHECKING_WAITING_LINE,
  assembleCheckingOutcomes,
  parseCheckingPartValue,
  type CheckingAreaPayload,
  type CheckingCrimePayload,
  type CheckingGroupResult,
  type CheckingNearbyPayload,
  type CheckingPart,
  type CheckingSafetySubstepKey,
  type CheckingSegment,
} from "../lib/journey";
import { RESULTS_READY_EVENT, readResultsReadyFlag, resultsReadyKey } from "../lib/results-ready";
import { fireJourneyEvent } from "./JourneyBeacon";

// The checking screen — the founder-chosen design (ruling
// 19 Nov 2026): Sample 7, "The Recommendation, Combined",
// as drawn in Final Sample Master view 2.
//
// The form: a rotating headline sentence (the live line)
// naming the group in flight; the evidence feed — five
// rows, each completing with a FINDING line derived from
// the real served data for its group, never a bare "Done"
// (a group whose part serves a not-filed, not-covered or
// failure state completes with that honest named state
// instead); and the seal — a five-segment ring around the
// house mark, one segment per completed group, stamping
// CHECKED when the last group lands, as the final beat
// before the reveal.
//
// The mechanics are D73's, unchanged: the same
// /api/check part calls fire in parallel (four since
// BUG-144 split the safety group's crime half out of
// the area part); a group completes
// only once its parts have settled, paced at least
// CHECKING_ROW_MS after the previous group's completion
// (smoothing over the real settlements, never a timer
// chain that can outrun or lag the data); the advance
// happens once all five groups have completed AND every
// part has settled, plus CHECKING_ADVANCE_MS — AND once
// the streamed results behind the screen have resolved
// (BUG-442: the results-ready beacon — the short-bundle
// derivation behind Results takes longer than the
// 600ms advance, so the old advance could flip into
// the Suspense fallback). The parts answer with the
// groups' derived completion lines (lib/journey.ts
// derives them server-side from the bundles — the
// bundles themselves never ship here), and they warm
// the D29 cache the server-rendered results behind this
// screen read.
//
// The last group's own progress (founder ruling, 9 Dec
// 2026): while Safety & surroundings runs, the row shows
// the work landing — one sub-step per real signal. The
// crime sub-step completes when the crime part settles;
// each flood sub-step completes when its layer's read
// lands, through one /api/check/flood-layer call per
// layer, fired with the parts and joining the same staged
// flood build the flood part and the streamed results
// share. The bar is the seven sub-steps plus the flood
// answer settling — eight steps, never time-based — so
// it reads 100% only when the flood part settles, which
// is when the row completes (BUG-455). It renders as
// eight segments, one per step (founder pick, 10 Dec
// 2026): a filled segment is a landed step, an unfilled
// one the track — the segments keep this bar from
// reading as a second copy of the screen's smooth top
// bar. The elapsed seconds are the row's measured
// running time. A layer call that fails leaves
// its sub-step pending; the row still completes on the
// flood part's settlement, so a failed progress call can
// never stall the screen (BUG-003).
//
// Accessibility: the role="status" region renders from the
// first paint and announces milestones only — each group's
// completion and the final CHECKED beat — never progress
// percentages. The seal is decorative (aria-hidden): its
// information is the feed's, and the final beat is the
// announcement. The safety row's progress bar is visual
// only: it carries its value for inspection, but the live
// region still announces milestones only.
//
// M7.14 counting: the mount is the check's start
// (check_started, rung from the journey), and a part call
// that fails — an error status or a network failure — is
// a failed check request in the D45 error class
// (page_error). Neither post carries the postcode or the
// home: the event names the part and the failure class
// only.

// The seal's five segment rotations (Master view 2's own
// geometry: r=66 on a 160 viewBox, each segment spanning
// a fifth of the ring less a 5-unit gap).
const SEAL_ROTATIONS = [-90, -18, 54, 126, 198];

type PartSettlements = {
  nearby?: CheckingPart<CheckingNearbyPayload>;
  flood?: CheckingPart<CheckingSegment[]>;
  crime?: CheckingPart<CheckingCrimePayload>;
  area?: CheckingPart<CheckingAreaPayload>;
};

// BUG-320: the session flag for a completed check —
// module-level so the effects can read it without
// closing over per-render helpers. A "1" for this
// postcode and home means the check already ran in
// this session; a fresh session, or private mode
// (where the read/write throw), replays honestly.
function checkedFlagKey(postcode: string, homeKey: string | null): string {
  return `cmnh:checked:${postcode}:${homeKey ?? ""}`;
}
function readCheckedFlag(postcode: string, homeKey: string | null): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window.sessionStorage.getItem(checkedFlagKey(postcode, homeKey)) === "1"
    );
  } catch {
    return false;
  }
}
function writeCheckedFlag(postcode: string, homeKey: string | null) {
  try {
    window.sessionStorage.setItem(checkedFlagKey(postcode, homeKey), "1");
  } catch {
    // Private mode or disabled storage: the check
    // replays, honestly, as before.
  }
}

export default function CheckingScreen({
  postcode,
  homeKey,
  heading,
  eyebrow,
  children,
}: {
  postcode: string;
  homeKey: string | null;
  heading: string;
  // The slim eyebrow (parity fix batch, items 2–4): the
  // Master's checking view is a STANDALONE screen — no
  // results H1, manifesto or scope line above it, no back
  // link, no visible status line; the only address
  // reference is this eyebrow ("19 Birkdale Rise ·
  // Hatfield Peverel · CM3 2JT"). At rung 2 the lead IS
  // the postcode and renders alone.
  eyebrow: { lead: string; town?: string | null };
  children: ReactNode;
}) {
  const [parts, setParts] = useState<PartSettlements>({});
  const [doneCount, setDoneCount] = useState(0);
  const [complete, setComplete] = useState(false);
  // BUG-442: the streamed results behind this screen
  // have resolved (the beacon fired) — the reveal's
  // third gate, beside the seal and the settlements.
  const [resultsReady, setResultsReady] = useState(false);
  // The safety row's flood sub-steps, each landed by its
  // own layer call (the crime sub-step needs no state —
  // it completes when the crime part settles, derived
  // below from parts.crime).
  const [safetyLayersDone, setSafetyLayersDone] = useState<
    Partial<Record<CheckingSafetySubstepKey, boolean>>
  >({});
  // The active row's elapsed clock: the mount starts the
  // first row's clock, and the pacing timer restarts it
  // as each row completes; the ticker below re-renders
  // every 100ms so the seconds shown are live. The clock
  // is display only — no pacing or settlement reads it,
  // so it can never move the check.
  const [activeSinceMs, setActiveSinceMs] = useState(() => Date.now());
  const [nowMs, setNowMs] = useState(() => Date.now());

  // BUG-320: a forward navigation back to this screen
  // must not re-run the check — the bundles are cached
  // server-side (D29), so the whole sequence would
  // replay from 0 for nothing. A session flag records a
  // completed check for this postcode and home; a
  // remount in the same session restores straight to the
  // results, with no part calls and no new check_started.
  // sessionStorage's per-tab scope matches the case
  // exactly — a fresh session replays honestly. The
  // restore reads in the mount effect, after hydration,
  // so there is no server/client mismatch — one frame
  // of the screen is the cost, and the results follow.
  // The real wiring: fire the four check calls in parallel
  // and record each part's settlement as it lands — the
  // derived group payload on success, the failure mark on
  // an error status, an unreadable body or a network
  // failure. BUG-144: the safety group's two parts —
  // flood and crime — fire FIRST, in the same moment as
  // the rest: the group stands last in the feed, and its
  // computation (the slowest on a cold postcode) runs
  // from the start, in parallel with the earlier groups.
  useEffect(() => {
    // BUG-320: this postcode and home already checked
    // in this session — restore straight to the results.
    // The restore reads sessionStorage in the mount
    // effect, after hydration, so there is no
    // server/client mismatch; the setState is the
    // restore itself, not a render cascade — hence the
    // targeted disable of the set-state-in-effect rule.
    if (readCheckedFlag(postcode, homeKey)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- post-hydration restore from sessionStorage (BUG-320); the one-frame flash is the accepted cost, documented above.
      setComplete(true);
      return;
    }
    let cancelled = false;
    fireJourneyEvent("check_started", { rung: homeKey ? 1 : 2 });
    const params = new URLSearchParams({ postcode });
    if (homeKey) params.set("home", homeKey);
    const settle = async <T,>(
      part: string,
      parse: (body: unknown) => T | null,
    ): Promise<CheckingPart<T>> => {
      try {
        const response = await fetch(`/api/check/${part}?${params.toString()}`);
        if (!response.ok) {
          fireJourneyEvent("page_error", {
            error_name: "CheckRequestFailed",
            error_message: `The ${part} part of the check answered HTTP ${response.status}`,
          });
          return { ok: false };
        }
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          // The part answered but its body could not be
          // read: the settlement is a failure for its
          // groups, and no page_error fires — the part did
          // answer, so it is not a failed check request in
          // the D45 sense the HTTP and network cases are.
          return { ok: false };
        }
        // The body is validated against the payload
        // contract before the assembly reads it (CI #247:
        // a blind cast let a drifted wire shape stall the
        // screen — the groups read as absent — and throw
        // mid-render). A mismatch settles the part as
        // failed, the same as an unreadable body: its
        // groups complete with their named failure lines
        // and the results still open.
        const value = parse(body);
        return value === null ? { ok: false } : { ok: true, value };
      } catch {
        fireJourneyEvent("page_error", {
          error_name: "CheckRequestFailed",
          error_message: `The ${part} part of the check could not be reached`,
        });
        return { ok: false };
      }
    };
    void settle("flood", (body) => parseCheckingPartValue("flood", body)).then((part) => {
      if (!cancelled) setParts((prev) => ({ ...prev, flood: part }));
    });
    void settle("crime", (body) => parseCheckingPartValue("crime", body)).then((part) => {
      if (!cancelled) setParts((prev) => ({ ...prev, crime: part }));
    });
    void settle("nearby", (body) => parseCheckingPartValue("nearby", body)).then((part) => {
      if (!cancelled) setParts((prev) => ({ ...prev, nearby: part }));
    });
    void settle("area", (body) => parseCheckingPartValue("area", body)).then((part) => {
      if (!cancelled) setParts((prev) => ({ ...prev, area: part }));
    });
    // The safety row's flood sub-steps: one call per
    // layer, fired with the parts, each settling when its
    // layer's read lands on the staged build. A call that
    // fails — an error status, an unreadable body, a
    // network failure — leaves its sub-step pending: the
    // row still completes on the flood part's settlement,
    // and no page_error fires — the part call is the check
    // request; the layer calls are its progress, not its
    // substance.
    for (const substep of CHECKING_SAFETY_SUBSTEPS) {
      if (substep.key === "crime") continue;
      void (async () => {
        try {
          const response = await fetch(
            `/api/check/flood-layer?${params.toString()}&layer=${substep.key}`,
          );
          if (!response.ok) return;
          const body: unknown = await response.json().catch(() => null);
          if (!body || typeof body !== "object") return;
          const state = (body as { state?: unknown }).state;
          if (state !== "done" && state !== "not-applicable") return;
          if (!cancelled) setSafetyLayersDone((prev) => ({ ...prev, [substep.key]: true }));
        } catch {
          return;
        }
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [postcode, homeKey]);

  // BUG-442: listen for the results-ready beacon — the
  // streamed results behind this screen announcing they
  // have resolved. The window flag covers the ordering
  // hazard: the beacon fires on the results' mount, and
  // a child effect runs before a parent effect, so the
  // results can resolve before this listener is attached.
  // The key is postcode + home, so a beacon from one
  // check can never release the screen for another.
  useEffect(() => {
    const key = resultsReadyKey(postcode, homeKey);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- post-mount flag read (BUG-442); the beacon may already have fired before this listener attached, and the setState is the read itself, not a render cascade.
    if (readResultsReadyFlag(key)) setResultsReady(true);
    const onReady = (event: Event) => {
      if ((event as CustomEvent<string>).detail === key) setResultsReady(true);
    };
    window.addEventListener(RESULTS_READY_EVENT, onReady);
    return () => window.removeEventListener(RESULTS_READY_EVENT, onReady);
  }, [postcode, homeKey]);

  // BUG-453: the outcomes are memoized on the parts —
  // the 100 ms elapsed ticker re-renders this screen
  // every 100 ms, and the pacing effect below depends on
  // the outcomes object: computed inline, it is a fresh
  // identity on every render, so each ticker tick
  // restarts the effect's 720 ms timer and the seal
  // never completes (doneCount stuck at 0, the screen
  // holding forever on a warm check — 16 of the 17
  // CI #452 failures). Memoized, the identity only
  // changes when a part settles, and the ticker's
  // re-renders cannot touch the timer. The district
  // screen already does this (its useMemo at
  // DistrictCheckingScreen.tsx:158).
  const outcomes = useMemo(() => assembleCheckingOutcomes(parts), [parts]);
  const allSettled =
    parts.nearby !== undefined &&
    parts.flood !== undefined &&
    parts.crime !== undefined &&
    parts.area !== undefined;
  const sealed = doneCount >= CHECKING_ROWS.length;

  // The active row's elapsed ticker: re-renders every
  // 100ms while the screen stands, so the seconds shown
  // are live. Display only — nothing reads it.
  useEffect(() => {
    if (complete || sealed) return;
    const id = setInterval(() => setNowMs(Date.now()), 100);
    return () => clearInterval(id);
  }, [complete, sealed]);

  // The safety row's progress, derived from the real
  // settlements: the crime sub-step completes when the
  // crime part settles, each flood sub-step when its
  // layer call answers done (or not-applicable, where
  // the build serves a named state with no layer reads).
  const isSafetySubstepDone = (key: CheckingSafetySubstepKey): boolean =>
    key === "crime" ? parts.crime !== undefined : safetyLayersDone[key] === true;
  const safetyDoneCount = CHECKING_SAFETY_SUBSTEPS.filter((substep) =>
    isSafetySubstepDone(substep.key),
  ).length;
  // BUG-455: the flood answer settling is the bar's
  // final step. The seven sub-steps can all land while
  // the flood part is still composing, so a seven-step
  // bar reads 100% before the answer is ready (the
  // founder's CM1 7QR check: full at 3.9 s, holding to
  // 11.5 s). The bar is the seven sub-steps plus the
  // flood part settling, so it reads 100% only when the
  // flood part settles — which is when the row completes.
  // A failed layer call leaves its sub-step pending, so
  // on that path the bar ends below 100% while the row
  // still completes: the bar reports real signals, it
  // never forces 100%.
  const safetyBarTotal = CHECKING_SAFETY_SUBSTEPS.length + 1;
  const safetyBarDone = safetyDoneCount + (parts.flood !== undefined ? 1 : 0);
  const currentSafetySubstep = CHECKING_SAFETY_SUBSTEPS.find(
    (substep) => !isSafetySubstepDone(substep.key),
  );
  // The tail line: every layer has landed and the bundle
  // is composing its maps and live warnings — the row
  // completes the moment the flood part settles.
  const currentSafetyLabel = currentSafetySubstep
    ? currentSafetySubstep.label
    : "Finishing the flood answer…";
  const safetyActive = !sealed && CHECKING_ROWS[doneCount]?.key === "safety";
  const safetyElapsedMs = safetyActive ? Math.max(0, nowMs - activeSinceMs) : 0;
  const safetyElapsedText = `${(safetyElapsedMs / 1000).toFixed(1)}s`;

  // The pacing: the next group completes CHECKING_ROW_MS
  // after the previous one, and only once its own outcome
  // exists (its parts have settled). The timer is the
  // floor; the data is the gate.
  useEffect(() => {
    if (sealed) return;
    const key = CHECKING_ROWS[doneCount].key;
    if (!outcomes[key]) return;
    const timer = setTimeout(() => {
      setDoneCount((count) => count + 1);
      // The next row's clock starts as it becomes active.
      setActiveSinceMs(Date.now());
    }, CHECKING_ROW_MS);
    return () => clearTimeout(timer);
  }, [doneCount, outcomes, sealed]);

  // The advance: all five groups complete AND every part
  // settled (the completion gate already implies it), then
  // CHECKING_ADVANCE_MS — the seal's stamp gets its beat —
  // AND the streamed results have resolved (BUG-442: the
  // results-ready beacon — the short-bundle derivation
  // behind Results takes ~1.5–2.2s after the last part
  // settles, longer than the 600ms advance, so the old
  // advance could flip into the Suspense fallback).
  // Sample B (founder ruling, 9 Dec 2026, BUG-452): the
  // reveal waits for the beacon only — there is no timed
  // fallback any more, so the screen holds until the
  // results are ready and the visitor never sees the
  // "Opening your results…" line. A failed Results still
  // releases the screen: its failure branch renders the
  // beacon too (app/search/home/page.tsx), and a failed
  // part settles as a failure mark, so the seal still
  // completes on its named failure lines.
  // BUG-320: the completion is recorded in the session
  // flag as the results open, so a forward navigation
  // back here restores instead of replaying.
  useEffect(() => {
    if (!sealed || !allSettled || !resultsReady || complete) return;
    const timer = setTimeout(() => {
      writeCheckedFlag(postcode, homeKey);
      setComplete(true);
    }, CHECKING_ADVANCE_MS);
    return () => clearTimeout(timer);
  }, [sealed, allSettled, resultsReady, complete, postcode, homeKey]);

  const currentRow = CHECKING_ROWS[doneCount] as (typeof CHECKING_ROWS)[number] | undefined;
  const ticker = sealed
    ? CHECKING_READY_TICKER
    : doneCount === 0 && parts.nearby === undefined
      ? CHECKING_START_LINE
      : (currentRow?.ticker ?? CHECKING_START_LINE);
  const stepLabel = sealed
    ? CHECKING_STEP_DONE
    : doneCount === 0
      ? CHECKING_START_LINE
      : CHECKING_STEP_RUNNING;
  const lastCompleted = doneCount > 0 ? CHECKING_ROWS[doneCount - 1] : undefined;
  const announcement = sealed
    ? CHECKING_READY_ANNOUNCEMENT
    : lastCompleted && outcomes[lastCompleted.key]
      ? `${lastCompleted.label} — ${outcomes[lastCompleted.key]!.line}`
      : "";

  return (
    <>
      {!complete && (
        <section className="checking" aria-label={heading}>
          <p className="addr-line">
            {eyebrow.lead !== postcode && (
              <>
                <b>{eyebrow.lead}</b>
                {eyebrow.town ? ` · ${eyebrow.town}` : ""} ·{" "}
              </>
            )}
            <b>{postcode}</b>
          </p>
          <h1 className="page-title">{heading}</h1>
          <p className="checking__intro">{CHECKING_INTRO}</p>

          {/* BUG-261 (24 Nov 2026): the dot used to stand
            beside the text span as its own inline-block,
            so when the headline wrapped to two lines the
            whole text box dropped to line two and the dot
            sat alone on line one. The dot now rides INSIDE
            the text span, at the head of its first line —
            it can never wrap alone, at any width. The fade
            still covers dot and text together. */}
          <p className="checking__ticker">
            <span key={ticker} className="checking__ticker-text">
              <span className="checking__ticker-dot" aria-hidden="true" />
              {ticker}
            </span>
          </p>

          <div className="checking__seal-wrap">
            <svg className="checking__seal" viewBox="0 0 160 160" aria-hidden="true">
              {SEAL_ROTATIONS.map((rotation, index) => (
                <circle
                  key={rotation}
                  className="checking__seal-seg"
                  data-on={index < doneCount ? "true" : undefined}
                  cx="80"
                  cy="80"
                  r="66"
                  strokeDasharray="77.94 336.75"
                  transform={`rotate(${rotation} 80 80)`}
                />
              ))}
              <path
                className="checking__seal-house"
                d="M52 84 L80 58 L108 84 M60 78 V106 H100 V78 M73 106 V92 H87 V106"
              />
              <g className="checking__seal-badge" data-on={sealed ? "true" : undefined}>
                <rect x="52" y="118" width="56" height="17" rx="8.5" />
                <text x="80" y="130" textAnchor="middle">
                  CHECKED
                </text>
              </g>
            </svg>
            <p className="checking__seal-caption">{CHECKING_SEAL_CAPTION}</p>
          </div>

          <div
            className="checking__progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={CHECKING_ROWS.length}
            aria-valuenow={doneCount}
            aria-label="Checks complete"
          >
            <div
              className="checking__progress-bar"
              style={{ width: `${(doneCount / CHECKING_ROWS.length) * 100}%` }}
            />
          </div>
          <p className="checking__stepline">
            <span>{stepLabel}</span>
            <b>{doneCount > 0 ? `${doneCount} of ${CHECKING_ROWS.length}` : ""}</b>
          </p>

          <ul className="checking__rows">
            {CHECKING_ROWS.map((row, index) => {
              const outcome: CheckingGroupResult | null = outcomes[row.key];
              const done = index < doneCount && outcome !== null;
              const active = !done && index === doneCount;
              const state = done ? outcome!.state : active ? "active" : "waiting";
              const stateText = done ? outcome!.line : active ? row.doing : CHECKING_WAITING_LINE;
              return (
                <li key={row.key} className="checking__row" data-row={row.key} data-state={state}>
                  <span className="checking__row-icon" data-state={state} aria-hidden="true">
                    {done && outcome!.state === "done" ? (
                      <svg viewBox="0 0 24 24" width="12" height="12">
                        <path
                          d="M4 12.5 L9.5 18 L20 6.5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : done ? (
                      <svg viewBox="0 0 24 24" width="12" height="12">
                        <path
                          d="M12 5.5 V13.5 M12 17.5 h.01"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : active ? (
                      <span className="checking__row-spinner" />
                    ) : (
                      <span className="checking__pendot" />
                    )}
                  </span>
                  <span className="checking__row-main">
                    <span className="checking__row-label">{row.label}</span>
                    <span className="checking__row-state">{stateText}</span>
                    {row.key === "safety" && active && (
                      <span className="checking__row-progress-block">
                        <span
                          className="checking__row-progress"
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={safetyBarTotal}
                          aria-valuenow={safetyBarDone}
                          aria-label="Safety check progress"
                        >
                          {Array.from({ length: safetyBarTotal }, (_, index) => (
                            <span
                              key={index}
                              className={
                                index < safetyBarDone
                                  ? "checking__row-progress-segment checking__row-progress-segment--done"
                                  : "checking__row-progress-segment"
                              }
                            />
                          ))}
                        </span>
                        <span className="checking__row-sub">
                          <span>{currentSafetyLabel}</span>
                          <b>{safetyElapsedText}</b>
                        </span>
                        {safetyElapsedMs >= CHECKING_ALMOST_THERE_MS && (
                          <span className="checking__row-almost">{CHECKING_ALMOST_THERE_LINE}</span>
                        )}
                      </span>
                    )}
                    <span className="checking__row-source">{row.source}</span>
                  </span>
                </li>
              );
            })}
          </ul>

          <p className="checking__final" data-visible={sealed ? "true" : undefined}>
            {CHECKING_FINAL_LINE}
          </p>
          <div className="visually-hidden" role="status" aria-live="polite">
            {announcement}
          </div>
        </section>
      )}

      {/* BUG-442: the held reveal — the district
          screen's pattern. The results mount hidden
          behind this screen from the start, so their
          streaming can resolve while the check runs and
          the beacon inside them can fire before the
          reveal; without this the reveal would still
          race the results' resolution, because a
          Suspense child only starts resolving once it
          mounts. The hidden holder is invisible and
          inert to sighted visitors and screen readers
          alike (the hidden attribute), and it costs
          nothing while the results are still suspended
          — the fallback is not rendered until the
          boundary itself resolves.
          BUG-446: the holder is NEVER swapped away.
          The old reveal returned <>{children}</> once
          complete, so React unmounted the hidden
          Results tree and mounted a fresh one —
          everything that fires on mount inside
          Results (CheckCompletedBeacon) fired twice.
          The reveal now only un-hides this one
          mounted tree (and unmounts the checking
          section), so the tree mounts exactly once. */}
      <div hidden={!complete}>{children}</div>
    </>
  );
}
