"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import {
  SHORTLIST_FULL_LINE,
  SHORTLIST_LIMIT,
  clearShortlistFullNotice,
  isCardSaved,
  isShortlistFullNoticeRequested,
  loadShortlist,
  subscribeShortlistChanged,
  subscribeShortlistFullNotice,
  type ShortlistCard,
  type ShortlistRecord,
} from "../lib/shortlist";

// BUG-483 (13 Dec 2026, Variant A): the full notice is one
// amber box under the buy bar — not a line in the button's
// place. It appears when a tap was refused while the list
// held 3, and goes away the moment a slot frees. The lead
// ("Your shortlist is full") is bold, the rest plain, the
// link at the end; both halves come from the pinned line
// so no component invents wording. The box is the buy
// bar's last child (ResultsPage renders it there); this
// component renders nothing on its own.

export default function ShortlistFullBox({ card }: { card: ShortlistCard }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const read = () => {
      const load = loadShortlist();
      if (load.status !== "ok") {
        setVisible(false);
        return;
      }
      const record: ShortlistRecord = load.record;
      if (record.cards.length < SHORTLIST_LIMIT) {
        clearShortlistFullNotice();
        setVisible(false);
        return;
      }
      setVisible(isShortlistFullNoticeRequested() && !isCardSaved(record, card.id));
    };
    read();
    const offRecord = subscribeShortlistChanged(read);
    const offNotice = subscribeShortlistFullNotice(read);
    return () => {
      offRecord();
      offNotice();
    };
  }, [card.id]);

  if (!visible) return null;

  const [lead, ...rest] = SHORTLIST_FULL_LINE.split(" — ");
  const restText = rest.join(" — ");
  return (
    <div className="shortlist-full-box" data-shortlist-state="full" role="status">
      <strong>{lead}</strong> — {restText}{" "}
      {/* BUG-402: client-side, so Back restores the
          results page from the router cache instead of
          re-rendering it behind the fallback. */}
      <Link href="/shortlist" prefetch={false}>
        See your shortlist
      </Link>
    </div>
  );
}
