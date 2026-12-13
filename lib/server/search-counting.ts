// The search counting (plan step M9.11; the founder's
// ruling of 22 Nov 2026, recorded in ADMIN-PAGE-PLAN):
// aggregate counts of searches and checks at FULL-
// POSTCODE grain — counts only, never tied to a
// visitor, a cookie or an IP, and the words a visitor
// typed are never stored. The shelves are migration
// 0044's (search_counts, search_last_type), aggregate
// by construction: no column could hold a person.
//
// Why not the journey events: their catalogue is
// pinned and their scan rejects a full postcode on
// sight — the no-address rule for EVENTS stands
// untouched. This counting is a separate, deliberate
// collection the founder ruled on, with its own
// Privacy-page sentence landing in the same step.
//
// WHAT IS COUNTED, exactly:
//   - A completed home check (a results page served,
//     rung 1 or 2) counts once under its search type,
//     once under its full postcode, and — where the
//     check began as a street search — once under the
//     street it served. A completed district check
//     (rung 3) counts once under the wider-area type
//     and nowhere else: a district has no full
//     postcode to count.
//   - The search type names how the counted journey
//     began: a postcode entry, a street pick (the
//     narrowed check), or a wider-area entry.
//   - A rung-2 serve also sets its postcode's
//     last-touch type (search_last_type): how that
//     postcode's most recent counted check began. A
//     paid claim then counts as one purchase under
//     its postcode, attributed to that last-touch
//     type — the standard entry is the postcode box,
//     so a postcode nobody has counted attributes to
//     'postcode'. Last-touch at postcode grain is an
//     aggregate attribution, the honest limit of
//     counting without tracking: it never names a
//     person, and the admin panel captions it as
//     counting, not tracking.
//   - A test-lane purchase counts apart
//     ('purchase-test'), so the admin page's test
//     toggle keeps the founder's own testing out of
//     the bought numbers exactly as it does for
//     orders. Checks carry a test split since
//     migration 0053 (the is_test label joins the
//     upsert key, so test and real checks are
//     separate rows): a check serve knows its own
//     environment, which supersedes the earlier
//     stated limit that a serve cannot know.
//
// The seam in the house pattern: an interface, a
// database implementation, and an in-memory
// implementation the tests run. Callers treat every
// write as fire-and-forget beside the act it counts
// (the claim, the serve): a dropped count is a gap in
// a chart, never a broken journey.

import type { AddressQueryable } from "../address";
import type { AdminCounting } from "../admin";
import { getDbPool } from "./db";
import { isTestData } from "./test-environment";

export type SearchType = "postcode" | "street" | "wider-area";

export interface SearchCountingStore {
  // A completed check serve (see the header for what
  // counts, and where).
  noteCheck(input: {
    type: SearchType;
    // The full postcode the check served; null for a
    // wider-area check.
    postcode: string | null;
    // The street a street search served — its normal
    // key (street + town, the street table's own form)
    // and its display label. Null for other types.
    street: { key: string; label: string } | null;
    // A rung-2 serve sets the postcode's last-touch
    // type; a rung-1 serve does not (its journey began
    // at an earlier serve or a pick the counting does
    // not follow).
    setsLastType: boolean;
    // The test-data label, where the caller knows it.
    // Where it is absent the store stamps it from the
    // environment (migration 0053's rule).
    isTest?: boolean;
    now?: Date;
  }): Promise<void>;
  // A paid claim: one purchase under its postcode,
  // attributed by the last-touch shelf.
  notePurchase(input: {
    postcode: string;
    testOrder: boolean;
    // The test-data label, where the caller knows it
    // (a live admin test purchases as test data under a
    // real payment). Where it is absent the store
    // stamps it from the environment.
    isTest?: boolean;
    now?: Date;
  }): Promise<void>;
  // The period's aggregates, in the admin
  // composition's own shape.
  readPeriod(input: { from: Date; to: Date }): Promise<AdminCounting>;
}

// The serve-time entry point (the journey-events
// pattern): counting never slows or breaks the journey
// it measures, so this never throws — a failed write
// is logged in the entry-log style and forgotten.
export async function noteCheckServe(input: {
  type: SearchType;
  postcode: string | null;
  street: { key: string; label: string } | null;
  setsLastType: boolean;
}): Promise<void> {
  try {
    await createDbSearchCountingStore(getDbPool()).noteCheck(input);
  } catch (error) {
    console.warn(
      `search counting outcome=dropped type=${input.type} reason=${
        error instanceof Error ? error.message.slice(0, 120) : "unknown"
      }`,
    );
  }
}

export function hourBucket(now: Date): Date {
  const bucket = new Date(now);
  bucket.setMinutes(0, 0, 0);
  return bucket;
}

function normalisePostcode(postcode: string): string {
  return postcode.trim().toUpperCase();
}

const ZERO_TYPES: Record<SearchType, number> = { postcode: 0, street: 0, "wider-area": 0 };

export function createDbSearchCountingStore(db: AddressQueryable): SearchCountingStore {
  async function bump(input: {
    bucket: Date;
    counter: string;
    type: SearchType;
    postcode: string;
    streetKey: string;
    streetLabel: string;
    isTest: boolean;
  }): Promise<void> {
    // The test-data label (migration 0053) joins the
    // upsert key: test and real counts are separate
    // rows, stamped from the environment at the write
    // unless the caller passed it explicitly.
    await db.query(
      `INSERT INTO search_counts (bucket, counter, search_type, postcode, street_key, street_label, count, is_test)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7)
       ON CONFLICT (bucket, counter, search_type, postcode, street_key, is_test)
       DO UPDATE SET count = search_counts.count + 1, street_label = EXCLUDED.street_label`,
      [
        input.bucket,
        input.counter,
        input.type,
        input.postcode,
        input.streetKey,
        input.streetLabel,
        input.isTest,
      ],
    );
  }

  return {
    async noteCheck(input) {
      const now = input.now ?? new Date();
      const bucket = hourBucket(now);
      const postcode = input.postcode ? normalisePostcode(input.postcode) : null;
      const isTest = input.isTest ?? isTestData();
      await bump({
        bucket,
        counter: "check",
        type: input.type,
        postcode: "",
        streetKey: "",
        streetLabel: "",
        isTest,
      });
      if (postcode) {
        await bump({
          bucket,
          counter: "check",
          type: input.type,
          postcode,
          streetKey: "",
          streetLabel: "",
          isTest,
        });
      }
      if (input.street) {
        await bump({
          bucket,
          counter: "check",
          type: "street",
          postcode: "",
          streetKey: input.street.key,
          streetLabel: input.street.label,
          isTest,
        });
      }
      if (input.setsLastType && postcode) {
        // The last-touch row is per (postcode, test
        // standing): a test check and a real check on
        // the same postcode attribute to different
        // purchases.
        await db.query(
          `INSERT INTO search_last_type (postcode, search_type, updated_at, is_test)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (postcode, is_test) DO UPDATE
             SET search_type = EXCLUDED.search_type, updated_at = EXCLUDED.updated_at`,
          [postcode, input.type, now, isTest],
        );
      }
    },

    async notePurchase(input) {
      const now = input.now ?? new Date();
      const postcode = normalisePostcode(input.postcode);
      const isTest = input.isTest ?? isTestData();
      // The purchase reads the last-touch row for its
      // own test standing (migration 0053).
      const { rows } = await db.query(
        `SELECT search_type FROM search_last_type WHERE postcode = $1 AND is_test = $2`,
        [postcode, isTest],
      );
      const type = ((rows as unknown as { search_type: SearchType }[])[0]?.search_type ??
        "postcode") as SearchType;
      await bump({
        bucket: hourBucket(now),
        counter: input.testOrder ? "purchase-test" : "purchase",
        type,
        postcode,
        streetKey: "",
        streetLabel: "",
        isTest,
      });
    },

    async readPeriod(input) {
      const byType = { ...ZERO_TYPES };
      const byTypeTest = { ...ZERO_TYPES };
      const { rows: typeRows } = await db.query(
        `SELECT counter, search_type, is_test, sum(count)::int AS n FROM search_counts
          WHERE bucket >= $1 AND bucket < $2 AND postcode = '' AND street_key = ''
          GROUP BY counter, search_type, is_test`,
        [input.from, input.to],
      );
      const checksByType = { ...ZERO_TYPES };
      const checksByTypeTest = { ...ZERO_TYPES };
      for (const row of typeRows as unknown as {
        counter: string;
        search_type: SearchType;
        is_test: boolean;
        n: number;
      }[]) {
        if (row.counter !== "check") continue;
        if (row.is_test) checksByTypeTest[row.search_type] = row.n;
        else checksByType[row.search_type] = row.n;
      }
      const { rows: purchaseRows } = await db.query(
        `SELECT counter, search_type, is_test, sum(count)::int AS n FROM search_counts
          WHERE bucket >= $1 AND bucket < $2 AND postcode <> ''
            AND counter IN ('purchase', 'purchase-test')
          GROUP BY counter, search_type, is_test`,
        [input.from, input.to],
      );
      for (const row of purchaseRows as unknown as {
        counter: string;
        search_type: SearchType;
        is_test: boolean;
        n: number;
      }[]) {
        // The test-data label is the authority (a live
        // admin test purchases under counter 'purchase'
        // with is_test true); the counter name is the
        // legacy split and agrees with it elsewhere.
        if (row.is_test) byTypeTest[row.search_type] = row.n;
        else byType[row.search_type] = row.n;
      }
      const { rows: postcodeRows } = await db.query(
        `SELECT postcode, is_test, sum(count)::int AS n FROM search_counts
          WHERE bucket >= $1 AND bucket < $2 AND counter = 'check' AND postcode <> ''
          GROUP BY postcode, is_test ORDER BY n DESC, postcode ASC`,
        [input.from, input.to],
      );
      const { rows: streetRows } = await db.query(
        `SELECT street_key, max(street_label) AS label, is_test, sum(count)::int AS n FROM search_counts
          WHERE bucket >= $1 AND bucket < $2 AND counter = 'check' AND street_key <> ''
          GROUP BY street_key, is_test ORDER BY n DESC, street_key ASC`,
        [input.from, input.to],
      );
      const splitRows = <T extends { is_test: boolean; n: number }>(rows: T[]) => ({
        real: rows.filter((row) => !row.is_test),
        test: rows.filter((row) => row.is_test),
      });
      const postcodes = splitRows(
        postcodeRows as unknown as { postcode: string; is_test: boolean; n: number }[],
      );
      const streets = splitRows(
        streetRows as unknown as {
          street_key: string;
          label: string;
          is_test: boolean;
          n: number;
        }[],
      );
      return {
        checksByPostcode: postcodes.real.map((row) => ({ postcode: row.postcode, checks: row.n })),
        checksByPostcodeTest: postcodes.test.map((row) => ({
          postcode: row.postcode,
          checks: row.n,
        })),
        checksByStreet: streets.real.map((row) => ({ label: row.label, checks: row.n })),
        checksByStreetTest: streets.test.map((row) => ({ label: row.label, checks: row.n })),
        checksByType,
        checksByTypeTest,
        purchasesByType: byType,
        purchasesByTypeTest: byTypeTest,
      };
    },
  };
}

// The in-memory implementation the tests run.
export function createMemorySearchCountingStore(): SearchCountingStore & {
  counts: Map<string, number>;
  lastType: Map<string, SearchType>;
} {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  // The last-touch shelf, keyed by postcode AND test
  // standing (migration 0053): a test check and a real
  // check on the same postcode attribute to different
  // purchases. The key is a JSON pair, like the counts'
  // composite key below.
  const lastType = new Map<string, SearchType>();
  const lastTypeKey = (postcode: string, isTest: boolean) => JSON.stringify([postcode, isTest]);
  // The street key carries its own "|" (street|town),
  // so the shelf's composite key is a JSON row, which
  // round-trips any field content. The test-data label
  // (migration 0053) joins the key: test and real
  // counts are separate rows.
  const keyOf = (
    bucket: Date,
    counter: string,
    type: string,
    postcode: string,
    streetKey: string,
    isTest: boolean,
  ) => JSON.stringify([bucket.toISOString(), counter, type, postcode, streetKey, isTest]);
  const bump = (
    bucket: Date,
    counter: string,
    type: SearchType,
    postcode: string,
    streetKey: string,
    streetLabel: string,
    isTest: boolean,
  ) => {
    const key = keyOf(bucket, counter, type, postcode, streetKey, isTest);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (streetLabel) labels.set(streetKey, streetLabel);
  };
  const inWindow = (bucketIso: string, from: Date, to: Date) => {
    const at = new Date(bucketIso).getTime();
    return at >= from.getTime() && at < to.getTime();
  };

  return {
    counts,
    lastType,
    async noteCheck(input) {
      const now = input.now ?? new Date();
      const bucket = hourBucket(now);
      const postcode = input.postcode ? normalisePostcode(input.postcode) : null;
      const isTest = input.isTest ?? isTestData();
      bump(bucket, "check", input.type, "", "", "", isTest);
      if (postcode) bump(bucket, "check", input.type, postcode, "", "", isTest);
      if (input.street)
        bump(bucket, "check", "street", "", input.street.key, input.street.label, isTest);
      if (input.setsLastType && postcode) lastType.set(lastTypeKey(postcode, isTest), input.type);
    },
    async notePurchase(input) {
      const now = input.now ?? new Date();
      const postcode = normalisePostcode(input.postcode);
      const isTest = input.isTest ?? isTestData();
      const type = lastType.get(lastTypeKey(postcode, isTest)) ?? "postcode";
      bump(
        hourBucket(now),
        input.testOrder ? "purchase-test" : "purchase",
        type,
        postcode,
        "",
        "",
        isTest,
      );
    },
    async readPeriod(input) {
      const result: AdminCounting = {
        checksByPostcode: [],
        checksByPostcodeTest: [],
        checksByStreet: [],
        checksByStreetTest: [],
        checksByType: { ...ZERO_TYPES },
        checksByTypeTest: { ...ZERO_TYPES },
        purchasesByType: { ...ZERO_TYPES },
        purchasesByTypeTest: { ...ZERO_TYPES },
      };
      const byPostcode = new Map<string, number>();
      const byPostcodeTest = new Map<string, number>();
      const byStreet = new Map<string, number>();
      const byStreetTest = new Map<string, number>();
      for (const [key, n] of counts) {
        const [bucketIso, counter, type, postcode, streetKey, isTest] = JSON.parse(key) as [
          string,
          string,
          string,
          string,
          string,
          boolean,
        ];
        if (!inWindow(bucketIso, input.from, input.to)) continue;
        if (counter === "check" && postcode === "" && streetKey === "") {
          if (isTest) result.checksByTypeTest[type as SearchType] += n;
          else result.checksByType[type as SearchType] += n;
        } else if (counter === "check" && postcode !== "") {
          const target = isTest ? byPostcodeTest : byPostcode;
          target.set(postcode, (target.get(postcode) ?? 0) + n);
        } else if (counter === "check" && streetKey !== "") {
          const target = isTest ? byStreetTest : byStreet;
          target.set(streetKey, (target.get(streetKey) ?? 0) + n);
        } else if (counter === "purchase" || counter === "purchase-test") {
          // The test-data label is the authority (a live
          // admin test purchases under counter 'purchase'
          // with is_test true); the counter name is the
          // legacy split.
          if (isTest) result.purchasesByTypeTest[type as SearchType] += n;
          else result.purchasesByType[type as SearchType] += n;
        }
      }
      const sortedPostcodes = (map: Map<string, number>) =>
        [...map.entries()]
          .map(([postcode, checks]) => ({ postcode, checks }))
          .sort((a, b) => b.checks - a.checks || a.postcode.localeCompare(b.postcode));
      const sortedStreets = (map: Map<string, number>) =>
        [...map.entries()]
          .map(([key, checks]) => ({ label: labels.get(key) ?? key, checks }))
          .sort((a, b) => b.checks - a.checks || a.label.localeCompare(b.label));
      result.checksByPostcode = sortedPostcodes(byPostcode);
      result.checksByPostcodeTest = sortedPostcodes(byPostcodeTest);
      result.checksByStreet = sortedStreets(byStreet);
      result.checksByStreetTest = sortedStreets(byStreetTest);
      return result;
    },
  };
}
