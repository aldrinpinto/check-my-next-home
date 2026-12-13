// The gift-token store (plan step M7.13, decision D21;
// the claim shell).
//
// The seam the claim flow runs on, in the house pattern
// (lib/server/resolve-records.ts): an interface, a
// database implementation over migration 0034's table,
// and an in-memory implementation the tests run. The
// lifecycle decisions themselves — which state a record
// serves, what a claim attempt means — are pure and
// live in lib/gift.ts; this file owns only the shelf
// and the writes.
//
// THE M9 WIRING POINTS, named so M9.6/M9.8 pick them up
// by name:
//   - issue()          — M9.6 calls this on a PAID order
//                        record, exactly once per order
//                        (never on a free-window or
//                        gifted order; inactive until
//                        the first paid report). The
//                        delivery email's gift block
//                        (M8.6) carries giftClaimPath(
//                        record.token).
//   - findClaimedByEmail() — M9.6's payment flow calls
//                        this at order time so a bound
//                        gift auto-applies (test (i)).
//   - markRedeemed()   — the delivery path calls this
//                        when the gifted report is
//                        DELIVERED to the bound email —
//                        only delivery consumes the gift.
//   - voidByOrderRef() — M9.8's refund transition calls
//                        this when the issuing order's
//                        refund completes in full: an
//                        Issued gift is voided (its
//                        pending confirmation cleared
//                        with it), a Claimed gift is
//                        voided, and a Redeemed gift
//                        STANDS — answered unchanged, so
//                        the caller records that the
//                        gift stood.
//
// The gift claimed/redeemed measurement events (M7.14)
// attach at bindByConfirm() and markRedeemed() — the two
// transitions, each a single named operation here. WIRED
// at M7.14: each factory takes a journey sink; the
// database store's default sink records the event into
// the journey events table (the fact only — never the
// token, never an email), and the memory store's sink is
// the tests' capture. A sink fires ONLY on the real
// transition: a refused or repeated bind/redeem records
// nothing, so the counts are the transitions themselves.

import { randomBytes } from "node:crypto";

import {
  GIFT_VALIDITY_MS,
  canonicalEmail,
  giftClaimedPageServes,
  isGiftTokenForm,
  normaliseEmail,
  type GiftRecord,
} from "../gift";
import type { FulfilmentClaimStore } from "./fulfilment";
import type { AddressQueryable } from "../address";
import { recordJourneyEvent } from "./journey-events";
import { isTestData } from "./test-environment";

export type GiftJourneySink = (event: "gift_claimed" | "gift_redeemed") => void;

// A token is 24 random bytes — 32 base64url characters
// of randomness: long and un-guessable (the Check
// Together token rule, M8.6's standard). The
// confirmation credential is the same shape: the
// emailed link is a bearer credential for exactly one
// binding.
export function newGiftToken(): string {
  return randomBytes(24).toString("base64url");
}

export function newConfirmToken(): string {
  return randomBytes(24).toString("base64url");
}

export interface GiftStore {
  // Create an Issued gift for a buyer. Emails are
  // normalised here as at every write. `now` is
  // injectable for tests; production passes nothing.
  issue(input: {
    buyerEmail: string;
    orderRef?: string | null;
    // The test-data label, where the caller knows it
    // (the delivery passes its claim's standing). Where
    // it is absent the store stamps it from the
    // environment (migration 0053's rule).
    isTest?: boolean;
    now?: Date;
  }): Promise<GiftRecord>;
  getByToken(token: string): Promise<GiftRecord | null>;
  // (Re)start the pending confirmation: replaces any
  // earlier pending wholesale, so only the latest
  // emailed link can bind.
  setPending(token: string, pendingEmail: string, pendingToken: string, now: Date): Promise<void>;
  // Drop the pending without binding (the send failed —
  // a failed send leaves nothing half-claimed).
  clearPending(token: string): Promise<void>;
  // Bind by confirmation: if the record is still
  // Issued, still in date, and carries this pending
  // token, bind its pending email and clear the
  // pending. Answers the bound record, or null when the
  // link no longer matches (superseded, already bound,
  // expired, or never pending).
  bindByConfirm(token: string, pendingToken: string, now: Date): Promise<GiftRecord | null>;
  // Consume the gift on delivery to the bound email.
  // Idempotent in effect: redeeming a redeemed gift
  // answers the record unchanged.
  markRedeemed(token: string, now: Date): Promise<GiftRecord | null>;
  // The live claimed gift bound to this email, if any:
  // claimed, unconsumed, unexpired (test (i)'s lookup).
  findClaimedByEmail(email: string, now: Date): Promise<GiftRecord | null>;
  // The gift an order issued, if any (M9.8): the
  // refund transition finds the order's gift by the
  // order's own reference — never by buyer email, so a
  // second genuine order by the same buyer is never
  // touched by the first order's refund.
  getByOrderRef(orderRef: string): Promise<GiftRecord | null>;
  // Void the order's gift (M9.8): Issued → Voided with
  // any pending confirmation cleared; Claimed →
  // Voided; Redeemed stands untouched. Answers the
  // record as it stands after the call (null where the
  // order issued no gift), so the caller records the
  // gift consequence from the record's own status.
  // Idempotent: voiding a voided gift answers it
  // unchanged.
  voidByOrderRef(orderRef: string, now: Date): Promise<GiftRecord | null>;
  // Every gift issued inside a window, oldest first
  // (the admin page's Gifts panel, M9.11).
  listIssuedInPeriod(filter: { from: Date; to: Date }): Promise<GiftRecord[]>;
}

// The gift visit (BUG-223): the cmnh-gift cookie the
// claim and confirm routes set (path "/", value = the
// gift token) is the visit's gift — lib/gift.ts's own
// note says it exists "so M9's payment surface can
// show the 'gift applied' banner during that visit".
// Until this stack nothing ever READ the cookie: the
// claim bound, the claimed page's search carried
// nothing, and the free page and the payment page
// showed the £4.99 checkout to a gift holder — the
// gift only surfaced after the visitor typed the
// claimed email AND ticked a consent line that says
// "By paying". This reader completes the designed
// mechanism: a token whose gift stands claimed
// (bound, unconsumed, in date — the claimed page's
// own predicate) resolves to the email it is bound
// to, the only email the gift can be redeemed with.
// Anything else (no cookie, a malformed token, an
// unclaimed / redeemed / expired / voided gift)
// resolves to nothing, and the surfaces render their
// ordinary paid form. Gift STATE is never held in the
// cookie: the token is read only by the server, and
// the record decides.
//
// BUG-224 — one gift, one home. The gift record
// stays "claimed" between the order being placed and
// the worker delivering it (delivery is what consumes
// the gift, markRedeemed), so the record alone cannot
// tell a spent gift from a waiting one: a claimant
// who ordered home A free would still resolve on
// home B, and on every home after, until the worker
// ran. The order is the spend. A gifted fulfilment
// claim stands for the token the moment the order is
// placed (its ref IS the gift token), so this reader
// also asks the claim store: a gifted claim standing
// in any state but "failed" spends the gift, and the
// visit resolves to nothing — home B, and home C,
// and a back-navigation from the success page, all
// show £4.99. "Failed" is the one exception, by
// design: M9.7's gap-4 ruling (R3) retakes a failed
// gift claim when the buyer returns, because the
// gift was never consumed — so a failed claim leaves
// the gift usable, and the retake road stands. The
// reader asks the claim store only after the record
// itself serves, so a non-gift visit still costs no
// second read.
export async function claimedGiftForVisit(
  store: GiftStore,
  token: string | undefined,
  now: Date,
  claims: FulfilmentClaimStore,
): Promise<{ token: string; claimantEmail: string } | null> {
  if (token === undefined || !isGiftTokenForm(token)) return null;
  const record = await store.getByToken(token);
  if (record === null || !giftClaimedPageServes(record, now)) return null;
  if (record.claimantEmail === null) return null;
  // BUG-224: a gifted order already stands for this
  // token — the gift bought one home, and it is spent
  // for ordering, whatever the record still says.
  // Only a failed claim leaves it usable (R3).
  const claim = await claims.getByRef(record.token);
  if (claim !== null && claim.kind === "gifted" && claim.status !== "failed") return null;
  return { token: record.token, claimantEmail: record.claimantEmail };
}

// BUG-290 — a gifted order inherits the test standing of
// the paid order that issued the gift. A gift carries no
// payment of its own, so its mode is its source's: the
// gift's order_ref names the paid order, and that order's
// own TEST flag — written at its fulfilment from the
// payment's livemode — decides. Where the gift or its
// source order cannot be resolved the order reads as
// real, exactly as before: the claim still stands either
// way, and an unresolvable source never blocks a gift
// redemption.
export async function giftSourceTestOrder(
  deps: {
    gifts: GiftStore;
    orders: { getByRef(ref: string): Promise<{ testOrder: boolean } | null> };
  },
  token: string,
): Promise<boolean> {
  try {
    const gift = await deps.gifts.getByToken(token);
    if (!gift?.orderRef) return false;
    const source = await deps.orders.getByRef(gift.orderRef);
    return source?.testOrder ?? false;
  } catch {
    return false;
  }
}

interface GiftRow {
  token: string;
  buyer_email: string;
  claimant_email: string | null;
  status: GiftRecord["status"];
  order_ref: string | null;
  issued_at: Date;
  expires_at: Date;
  claimed_at: Date | null;
  redeemed_at: Date | null;
  voided_at: Date | null;
  pending_email: string | null;
  pending_token: string | null;
  pending_sent_at: Date | null;
  is_test: boolean;
}

function toRecord(row: GiftRow): GiftRecord {
  return {
    token: row.token,
    buyerEmail: row.buyer_email,
    claimantEmail: row.claimant_email,
    status: row.status,
    orderRef: row.order_ref,
    isTest: row.is_test,
    issuedAt: new Date(row.issued_at),
    expiresAt: new Date(row.expires_at),
    claimedAt: row.claimed_at ? new Date(row.claimed_at) : null,
    redeemedAt: row.redeemed_at ? new Date(row.redeemed_at) : null,
    voidedAt: row.voided_at ? new Date(row.voided_at) : null,
    pendingEmail: row.pending_email,
    pendingToken: row.pending_token,
    pendingSentAt: row.pending_sent_at ? new Date(row.pending_sent_at) : null,
  };
}

const COLUMNS = `token, buyer_email, claimant_email, status, order_ref,
  issued_at, expires_at, claimed_at, redeemed_at, voided_at,
  pending_email, pending_token, pending_sent_at, is_test`;

export function createDbGiftStore(db: AddressQueryable, sink?: GiftJourneySink): GiftStore {
  const journeySink: GiftJourneySink =
    sink ??
    ((event) => {
      void recordJourneyEvent(db, { event, routePattern: "/gift" });
    });
  async function getByToken(token: string): Promise<GiftRecord | null> {
    const { rows } = await db.query(`SELECT ${COLUMNS} FROM gift_tokens WHERE token = $1`, [token]);
    const row = (rows as unknown as GiftRow[])[0];
    return row ? toRecord(row) : null;
  }

  return {
    async issue(input) {
      const now = input.now ?? new Date();
      const record: GiftRecord = {
        token: newGiftToken(),
        buyerEmail: normaliseEmail(input.buyerEmail),
        claimantEmail: null,
        status: "issued",
        orderRef: input.orderRef ?? null,
        isTest: input.isTest ?? isTestData(),
        issuedAt: now,
        expiresAt: new Date(now.getTime() + GIFT_VALIDITY_MS),
        claimedAt: null,
        redeemedAt: null,
        voidedAt: null,
        pendingEmail: null,
        pendingToken: null,
        pendingSentAt: null,
      };
      await db.query(
        `INSERT INTO gift_tokens (${COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          record.token,
          record.buyerEmail,
          record.claimantEmail,
          record.status,
          record.orderRef,
          record.issuedAt,
          record.expiresAt,
          record.claimedAt,
          record.redeemedAt,
          record.voidedAt,
          record.pendingEmail,
          record.pendingToken,
          record.pendingSentAt,
          record.isTest,
        ],
      );
      return record;
    },

    getByToken,

    async setPending(token, pendingEmail, pendingToken, now) {
      await db.query(
        `UPDATE gift_tokens
            SET pending_email = $2, pending_token = $3, pending_sent_at = $4
          WHERE token = $1 AND status = 'issued'`,
        [token, normaliseEmail(pendingEmail), pendingToken, now],
      );
    },

    async clearPending(token) {
      await db.query(
        `UPDATE gift_tokens
            SET pending_email = NULL, pending_token = NULL, pending_sent_at = NULL
          WHERE token = $1 AND status = 'issued'`,
        [token],
      );
    },

    async bindByConfirm(token, pendingToken, now) {
      // The conditions live in the write itself: still
      // Issued, the pending token still the live one,
      // and the gift still in date at the moment of
      // binding — a confirmation clicked after day 30
      // binds nothing.
      const { rows } = await db.query(
        `UPDATE gift_tokens
            SET status = 'claimed',
                claimant_email = pending_email,
                claimed_at = $3,
                pending_email = NULL, pending_token = NULL, pending_sent_at = NULL
          WHERE token = $1 AND status = 'issued' AND pending_token = $2 AND expires_at > $3
          RETURNING ${COLUMNS}`,
        [token, pendingToken, now],
      );
      const row = (rows as unknown as GiftRow[])[0];
      if (!row) return null;
      journeySink("gift_claimed");
      return toRecord(row);
    },

    async markRedeemed(token, now) {
      const { rows } = await db.query(
        `UPDATE gift_tokens
            SET status = 'redeemed', redeemed_at = $2
          WHERE token = $1 AND status = 'claimed'
          RETURNING ${COLUMNS}`,
        [token, now],
      );
      const row = (rows as unknown as GiftRow[])[0];
      if (row) {
        journeySink("gift_redeemed");
        return toRecord(row);
      }
      // Already redeemed (or unknown): answer what
      // stands, so a duplicate delivery call is a
      // no-op, never an error.
      return getByToken(token);
    },

    async findClaimedByEmail(email, now) {
      // BUG-267: the match is on the CANONICAL form, so
      // a variant of the bound address (+tag, dots,
      // googlemail.com) finds the same gift. The
      // canonical rule lives in one JS function by
      // design (lib/gift.ts) and is not duplicated in
      // SQL, so the read fetches the live claimed gifts
      // and filters here: the set is bounded by the
      // 30-day validity window (claimed, unexpired),
      // and the earliest claim still wins.
      const wanted = canonicalEmail(email);
      const { rows } = await db.query(
        `SELECT ${COLUMNS} FROM gift_tokens
          WHERE status = 'claimed' AND expires_at > $1
          ORDER BY claimed_at ASC`,
        [now],
      );
      for (const row of rows as unknown as GiftRow[]) {
        if (row.claimant_email !== null && canonicalEmail(row.claimant_email) === wanted) {
          return toRecord(row);
        }
      }
      return null;
    },

    async getByOrderRef(orderRef) {
      const { rows } = await db.query(
        `SELECT ${COLUMNS} FROM gift_tokens WHERE order_ref = $1 LIMIT 1`,
        [orderRef],
      );
      const row = (rows as unknown as GiftRow[])[0];
      return row ? toRecord(row) : null;
    },

    async voidByOrderRef(orderRef, now) {
      // The conditions live in the write itself: only
      // an Issued or Claimed gift voids — a Redeemed
      // gift is never touched by this statement, and a
      // pending confirmation dies with the void so a
      // confirmation link clicked afterwards binds
      // nothing (bindByConfirm requires Issued anyway;
      // clearing keeps the record honest).
      const { rows } = await db.query(
        `UPDATE gift_tokens
            SET status = 'voided', voided_at = $2,
                pending_email = NULL, pending_token = NULL, pending_sent_at = NULL
          WHERE order_ref = $1 AND status IN ('issued', 'claimed')
          RETURNING ${COLUMNS}`,
        [orderRef, now],
      );
      const row = (rows as unknown as GiftRow[])[0];
      if (row) return toRecord(row);
      // Nothing voided — either the order issued no
      // gift, or its gift stands Redeemed (or already
      // Voided): answer what stands.
      const { rows: standing } = await db.query(
        `SELECT ${COLUMNS} FROM gift_tokens WHERE order_ref = $1 LIMIT 1`,
        [orderRef],
      );
      const found = (standing as unknown as GiftRow[])[0];
      return found ? toRecord(found) : null;
    },

    async listIssuedInPeriod(filter) {
      const { rows } = await db.query(
        `SELECT ${COLUMNS} FROM gift_tokens
          WHERE issued_at >= $1 AND issued_at < $2 ORDER BY issued_at ASC`,
        [filter.from, filter.to],
      );
      return (rows as unknown as GiftRow[]).map(toRecord);
    },
  };
}

// The in-memory implementation the tests run — the
// resolve-records pattern, with an injectable clock.
export function createMemoryGiftStore(
  now: () => Date = () => new Date(),
  sink?: GiftJourneySink,
): GiftStore {
  const records = new Map<string, GiftRecord>();
  const clone = (record: GiftRecord): GiftRecord => ({ ...record });

  return {
    async issue(input) {
      const at = input.now ?? now();
      const record: GiftRecord = {
        token: newGiftToken(),
        buyerEmail: normaliseEmail(input.buyerEmail),
        claimantEmail: null,
        status: "issued",
        orderRef: input.orderRef ?? null,
        isTest: input.isTest ?? isTestData(),
        issuedAt: at,
        expiresAt: new Date(at.getTime() + GIFT_VALIDITY_MS),
        claimedAt: null,
        redeemedAt: null,
        voidedAt: null,
        pendingEmail: null,
        pendingToken: null,
        pendingSentAt: null,
      };
      records.set(record.token, record);
      return clone(record);
    },

    async getByToken(token) {
      const record = records.get(token);
      return record ? clone(record) : null;
    },

    async setPending(token, pendingEmail, pendingToken, at) {
      const record = records.get(token);
      if (!record || record.status !== "issued") return;
      record.pendingEmail = normaliseEmail(pendingEmail);
      record.pendingToken = pendingToken;
      record.pendingSentAt = at;
    },

    async clearPending(token) {
      const record = records.get(token);
      if (!record || record.status !== "issued") return;
      record.pendingEmail = null;
      record.pendingToken = null;
      record.pendingSentAt = null;
    },

    async bindByConfirm(token, pendingToken, at) {
      const record = records.get(token);
      if (!record || record.status !== "issued") return null;
      if (record.expiresAt.getTime() <= at.getTime()) return null;
      if (!record.pendingToken || record.pendingToken !== pendingToken) return null;
      record.status = "claimed";
      record.claimantEmail = record.pendingEmail;
      record.claimedAt = at;
      record.pendingEmail = null;
      record.pendingToken = null;
      record.pendingSentAt = null;
      sink?.("gift_claimed");
      return clone(record);
    },

    async markRedeemed(token, at) {
      const record = records.get(token);
      if (!record) return null;
      if (record.status !== "claimed") return clone(record);
      record.status = "redeemed";
      record.redeemedAt = at;
      sink?.("gift_redeemed");
      return clone(record);
    },

    async findClaimedByEmail(email, at) {
      const wanted = canonicalEmail(email);
      for (const record of records.values()) {
        if (
          record.claimantEmail !== null &&
          canonicalEmail(record.claimantEmail) === wanted &&
          record.status === "claimed" &&
          record.expiresAt.getTime() > at.getTime()
        ) {
          return clone(record);
        }
      }
      return null;
    },

    async getByOrderRef(orderRef) {
      for (const record of records.values()) {
        if (record.orderRef === orderRef) return clone(record);
      }
      return null;
    },

    async voidByOrderRef(orderRef, at) {
      for (const record of records.values()) {
        if (record.orderRef !== orderRef) continue;
        if (record.status === "issued" || record.status === "claimed") {
          record.status = "voided";
          record.voidedAt = at;
          record.pendingEmail = null;
          record.pendingToken = null;
          record.pendingSentAt = null;
        }
        return clone(record);
      }
      return null;
    },

    async listIssuedInPeriod(filter) {
      return [...records.values()]
        .filter((record) => record.issuedAt >= filter.from && record.issuedAt < filter.to)
        .sort((a, b) => a.issuedAt.getTime() - b.issuedAt.getTime())
        .map(clone);
    },
  };
}
