// The filed counties (BUG-480).
//
// The suggest path's Places group needs the county set
// — the shared settlement filter drops county forms by
// it (lib/district.ts's cleanSettlements, BUG-034) and
// the place display joins a trailing county with a comma
// by it (lib/server/places.ts's commaCountyDisplay,
// BUG-323). It used to read the set with SELECT DISTINCT
// county over the whole 31.7M-row sales register
// (6,667 ms measured 11 Dec 2026) — and the suggest
// route runs it on its bounded session under the 3 s
// statement timeout, so the scan was cancelled on every
// keystroke, the cache never warmed, and the Places
// group never served. This module files the set once,
// when the register is filed, so the read is one indexed
// lookup over 132 rows: one row per county.
//
// WRITER. refreshFiledCounties recomputes the whole
// table from the filed register in one statement (the
// upsert plus the stale-county delete), and runs at the
// end of the sold-prices filing — national pass and
// monthly update — after the filing has committed, so it
// reads the new register, and at the end of the golden
// seed. It is a full recompute, not an increment: the
// monthly update deletes rows too, and a deleted sale
// can take the last filing of a county with it, so only
// a recompute is always right. The cost is one DISTINCT
// pass over the register, paid once per filing instead
// of once per keystroke.
//
// FAILURE. The refresh is best-effort by design
// (refreshFiledCountiesBestEffort below): the county set
// is a fast path over filed data, and the read serves
// the last filed set when a refresh fails, so a refresh
// failure degrades to yesterday's counties instead of
// failing a filing that has already landed. The failure
// is logged loudly — a missing refresh must never pass
// silently — but the filing's outcome stands.

export const FILED_COUNTIES_TABLE = "filed_counties";

// The table, for a database the migration has not yet
// reached (migration 0052 is the same statement — the
// loader works on either, as runNational's stage table
// does).
export const CREATE_FILED_COUNTIES_SQL = `
CREATE TABLE IF NOT EXISTS filed_counties (
  county TEXT PRIMARY KEY,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;

// One statement: the upsert of every filed county and
// the delete of counties that left the register, and
// the two counts.
export const REFRESH_FILED_COUNTIES_SQL = `
WITH refreshed AS (
  INSERT INTO filed_counties (county, updated_at)
  SELECT county, now()
    FROM (SELECT DISTINCT county FROM price_paid WHERE county IS NOT NULL) AS filed
  ON CONFLICT (county) DO UPDATE SET updated_at = EXCLUDED.updated_at
  RETURNING county
),
removed AS (
  DELETE FROM filed_counties
   WHERE county NOT IN (SELECT county FROM refreshed)
  RETURNING county
)
SELECT (SELECT count(*)::int FROM refreshed) AS upserted,
       (SELECT count(*)::int FROM removed) AS removed`;

/**
 * Recompute the whole filed_counties table from the
 * filed register.
 * @param {{ query: (text: string) => Promise<{ rows: any[] }> }} client
 * @param {{ log?: (message: string) => void }} [options]
 */
export async function refreshFiledCounties(client, { log = () => {} } = {}) {
  await client.query(CREATE_FILED_COUNTIES_SQL);
  const { rows } = await client.query(REFRESH_FILED_COUNTIES_SQL);
  const { upserted, removed } = rows[0] ?? { upserted: 0, removed: 0 };
  log(
    `Filed counties refreshed — ${upserted} counties filed, ${removed} counties that left the register removed.`,
  );
  return { upserted, removed };
}

// The filing hook: refresh, but never fail the filing
// for it. A refresh failure logs loudly (a stage marker
// where the caller has a progress logger, the plain
// logger otherwise) and the place read keeps the last
// filed set.
/**
 * @param {{ query: (text: string) => Promise<{ rows: any[] }> }} client
 * @param {{ log?: (message: string) => void, progress?: import("./progress.mjs").ProgressLogger | null }} [options]
 */
export async function refreshFiledCountiesBestEffort(
  client,
  { log = () => {}, progress = null } = {},
) {
  try {
    return await refreshFiledCounties(client, { log });
  } catch (error) {
    const note =
      `filed counties refresh failed (${error instanceof Error ? error.message : String(error)}) ` +
      `— the place read keeps the last filed set`;
    if (progress) progress.stage(note);
    else log(note);
    return { upserted: 0, removed: 0, failed: true };
  }
}
