"use client";

import { useEffect, useState } from "react";

import {
  SHORTLIST_LIMIT,
  SHORTLIST_UNAVAILABLE_LINE,
  addCardToRecord,
  clearShortlistFullNotice,
  isCardSaved,
  loadShortlist,
  notifyShortlistChanged,
  removeCardFromRecord,
  requestShortlistFullNotice,
  saveShortlist,
  subscribeShortlistChanged,
  type ShortlistCard,
  type ShortlistRecord,
} from "../lib/shortlist";
import { fireJourneyEvent } from "./JourneyBeacon";

// The add control (plan step M7.5, fold-ins 3, 4 and 8):
// "Shortlist this home" in two unmistakable states — one
// tap saves, tapping again un-saves. The card record is
// embedded by the server-rendered results page at render
// (fold-in 8), so the snapshot written here is provably the
// facts the visitor saw; this control stamps the save
// moment and writes through lib/shortlist.ts's storage
// contract, nothing else.
//
// The control sits inside the results page's buy bar,
// beside the report button (plan step M7.6 — the move
// this component's M7.5 note recorded as owed, discharged
// there; at rung 3, where there is no buy bar, it stays
// beside the scope-label heading). Parity fix batch
// (item 6, 18 Nov 2026): the Final Sample Master carries
// the control in the results head as well as the buy bar,
// so a rung-1 results page renders two instances — they
// stay in step through the change subscription below.
//
// When the list already holds 3, tapping add leaves the
// button's slot empty and the notice box under the buy bar
// (ShortlistFullBox) carries the message (BUG-483 Variant
// A, 13 Dec 2026 — the founder's 17 Nov 2026 simple
// message, moved out of the button row so it reads as a
// notice): nothing opens, nothing is saved, and removing
// a home on the shortlist page brings the button back.
// When storage itself is unavailable, the named line
// renders in place of the control — never a silent failure
// (fold-in 5).

type State =
  { kind: "pending" } | { kind: "unavailable" } | { kind: "ready"; record: ShortlistRecord };

export default function ShortlistButton({ card }: { card: ShortlistCard }) {
  const [state, setState] = useState<State>({ kind: "pending" });
  const [fullNotice, setFullNotice] = useState(false);

  useEffect(() => {
    const read = () => {
      const load = loadShortlist();
      if (load.status === "ok") {
        // BUG-483: a slot freed anywhere clears the notice —
        // the box goes away and this button comes back.
        if (load.record.cards.length < SHORTLIST_LIMIT) clearShortlistFullNotice();
        setState({ kind: "ready", record: load.record });
      } else {
        setState({ kind: "unavailable" });
      }
    };
    read();
    return subscribeShortlistChanged(read);
  }, []);

  if (state.kind === "unavailable") {
    return (
      <p className="shortlist-unavailable" data-shortlist-state="unavailable">
        {SHORTLIST_UNAVAILABLE_LINE}
      </p>
    );
  }

  const record = state.kind === "ready" ? state.record : null;
  const saved = record !== null && isCardSaved(record, card.id);

  const write = (next: ShortlistRecord): boolean => {
    if (!saveShortlist(next)) {
      setState({ kind: "unavailable" });
      return false;
    }
    setState({ kind: "ready", record: next });
    notifyShortlistChanged();
    return true;
  };

  const onToggle = () => {
    if (!record) return;
    if (saved) {
      // M7.14: the removal is counted — the fact only,
      // never which home (the event carries no card data).
      if (write(removeCardFromRecord(record, card.id))) {
        fireJourneyEvent("shortlist_remove");
      }
      return;
    }
    const attempt = addCardToRecord(record, { ...card, savedAt: new Date().toISOString() });
    if (attempt.outcome === "full") {
      setFullNotice(true);
      requestShortlistFullNotice();
      return;
    }
    setFullNotice(false);
    if (write(attempt.record) && attempt.outcome === "added") {
      fireJourneyEvent("shortlist_add");
    }
  };

  // The full message no longer stands in the button's
  // place: the tapped instance leaves its slot empty and
  // the notice box under the buy bar (ShortlistFullBox)
  // carries the message while the list is in fact full. A
  // removal elsewhere (the shortlist page, another tab)
  // re-reads the record through the subscription and the
  // button returns.
  if (fullNotice && record && !saved && record.cards.length >= SHORTLIST_LIMIT) {
    return null;
  }

  return (
    <div className="shortlist-control">
      {/* D70 R5: the control takes the design's pill form —
          the white pill, the saved state in the green tint.
          Its words are M7.5's pinned two states, unchanged. */}
      <button
        type="button"
        className={saved ? "shortlist-btn shortlist-btn--saved" : "shortlist-btn"}
        aria-pressed={saved}
        data-shortlist-toggle={card.id}
        onClick={onToggle}
      >
        {saved ? "Shortlisted — tap to remove" : "Shortlist this home"}
      </button>
    </div>
  );
}
