// The results-ready signal (BUG-442): the checking
// screen's reveal waits for the streamed results behind
// it, not just for the part calls — and the results
// announce themselves with this event. The beacon is a
// tiny client component rendered at the end of
// <Results> (and in its failure branch, so a failed
// Results still releases the screen); the checking
// screen listens for it and also reads the window flag,
// which covers the case where the results mount before
// the screen's listener is attached.
//
// The flag is keyed by postcode + home, so a beacon
// from one check can never release the screen for a
// different check in the same session.

export const RESULTS_READY_EVENT = "cmnh:results-ready";

export function resultsReadyKey(postcode: string, homeKey: string | null): string {
  return `${postcode}:${homeKey ?? ""}`;
}

declare global {
  interface Window {
    __cmnhResultsReady?: string;
  }
}

export function markResultsReady(key: string): void {
  if (typeof window === "undefined") return;
  window.__cmnhResultsReady = key;
  window.dispatchEvent(new CustomEvent<string>(RESULTS_READY_EVENT, { detail: key }));
}

export function readResultsReadyFlag(key: string): boolean {
  if (typeof window === "undefined") return false;
  return window.__cmnhResultsReady === key;
}
