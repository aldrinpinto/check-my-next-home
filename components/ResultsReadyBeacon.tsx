"use client";

import { useEffect } from "react";

import { markResultsReady, resultsReadyKey } from "../lib/results-ready";

// BUG-442: the results-ready beacon. Rendered at the
// end of <Results> (and in its failure branch) so the
// checking screen knows the streamed results have
// resolved — the screen's reveal waits for this, not
// just for the part calls. It renders nothing.
export default function ResultsReadyBeacon({
  postcode,
  homeKey,
}: {
  postcode: string;
  homeKey: string | null;
}) {
  useEffect(() => {
    markResultsReady(resultsReadyKey(postcode, homeKey));
  }, [postcode, homeKey]);
  return null;
}
