// The district summaries (BUG-177, performance stack
// proposal 1).
//
// The place page's districtAreas read (lib/server/places.ts)
// scanned the sales register per view — five serial
// split_part scans over price_paid (31.6M rows) and
// picking_index (25M rows) for every district a place
// page names. This module files the per-district summary
// once, when the register is filed, so the read is one
// indexed lookup: one row per outward district, carrying
// the localities and towns with their filing counts
// (towns merged across both registers, exactly as the
// read merges them), the district's filed counties, and
// the smallest filed postcode with a locality (the bridge
// line's example). The composition stays at read time —
// cleanSettlements and the BUG-317 post-town rule run
// over the summary's inputs exactly as they ran over the
// live rows.
//
// WRITER. refreshDistrictSummaries recomputes the whole
// table from the filed registers in one statement (the
// upsert plus the stale-district delete), and runs at the
// end of the sold-prices national pass, the monthly update
// and the picking-index filing — after the filing has
// committed, so it reads the new register. It is a full
// recompute, not an increment: the monthly update deletes
// rows too, and a deleted sale can take the last filing
// of a locality with it, so only a recompute is always
// right. The cost is one aggregation pass over the
// registers, paid once per filing instead of once per
// place view.
//
// FAILURE. The refresh is best-effort by design
// (refreshDistrictSummariesBestEffort below): the
// summary is a fast path, and the read falls back to the
// live register queries for any district with no summary
// row, so a refresh failure degrades to today's behaviour
// instead of failing a filing that has already landed.
// The failure is logged loudly — a missing refresh must
// never pass silently — but the filing's outcome stands.

export const DISTRICT_SUMMARIES_TABLE = "district_summaries";

// The table, for a database the migration has not yet
// reached (migration 0050 is the same statement — the
// loader works on either, as runNational's stage table
// does).
export const CREATE_DISTRICT_SUMMARIES_SQL = `
CREATE TABLE IF NOT EXISTS district_summaries (
  outward TEXT PRIMARY KEY,
  localities JSONB NOT NULL DEFAULT '[]'::jsonb,
  towns JSONB NOT NULL DEFAULT '[]'::jsonb,
  counties JSONB NOT NULL DEFAULT '[]'::jsonb,
  example_postcode TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;

// One statement: the upsert of every filed outward, the
// delete of districts that left the register, and the two
// counts. The towns merge sums the two registers'
// filings per name, as the read's addCounted does.
export const REFRESH_DISTRICT_SUMMARIES_SQL = `
WITH pp_localities AS (
  SELECT split_part(postcode, ' ', 1) AS outward, locality AS name, count(*)::int AS filings
    FROM price_paid
   WHERE locality IS NOT NULL
   GROUP BY 1, 2
),
pp_towns AS (
  SELECT split_part(postcode, ' ', 1) AS outward, town AS name, count(*)::int AS filings
    FROM price_paid
   WHERE town IS NOT NULL
   GROUP BY 1, 2
),
pi_towns AS (
  SELECT split_part(postcode, ' ', 1) AS outward, town AS name, count(*)::int AS filings
    FROM picking_index
   WHERE town IS NOT NULL
   GROUP BY 1, 2
),
towns AS (
  SELECT outward, name, sum(filings)::int AS filings
    FROM (SELECT * FROM pp_towns UNION ALL SELECT * FROM pi_towns) AS merged
   GROUP BY 1, 2
),
counties AS (
  SELECT split_part(postcode, ' ', 1) AS outward, county AS name
    FROM price_paid
   WHERE county IS NOT NULL
   GROUP BY 1, 2
),
examples AS (
  -- BUG-456: the example postcode must be placeable —
  -- the sales table alone can name a postcode the
  -- directory no longer holds (MK1 1AH: 3 sales, no
  -- directory row). Only postcodes the directory holds
  -- can file as the district's example.
  SELECT split_part(postcode, ' ', 1) AS outward, min(postcode) AS postcode
    FROM price_paid
   WHERE locality IS NOT NULL
     AND EXISTS (SELECT 1 FROM postcode_cache pc WHERE pc.postcode = price_paid.postcode)
   GROUP BY 1
),
outwards AS (
  SELECT outward FROM pp_localities
   UNION SELECT outward FROM towns
   UNION SELECT outward FROM counties
   UNION SELECT outward FROM examples
),
refreshed AS (
  INSERT INTO district_summaries (outward, localities, towns, counties, example_postcode, updated_at)
  SELECT
    o.outward,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'filings', filings) ORDER BY name) FROM pp_localities l WHERE l.outward = o.outward), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name', name, 'filings', filings) ORDER BY name) FROM towns t WHERE t.outward = o.outward), '[]'::jsonb),
    COALESCE((SELECT jsonb_agg(name ORDER BY name) FROM counties c WHERE c.outward = o.outward), '[]'::jsonb),
    (SELECT postcode FROM examples e WHERE e.outward = o.outward),
    now()
    FROM outwards o
    ON CONFLICT (outward) DO UPDATE SET
      localities = EXCLUDED.localities,
      towns = EXCLUDED.towns,
      counties = EXCLUDED.counties,
      example_postcode = EXCLUDED.example_postcode,
      updated_at = EXCLUDED.updated_at
  RETURNING outward
),
removed AS (
  DELETE FROM district_summaries
   WHERE outward NOT IN (SELECT outward FROM refreshed)
  RETURNING outward
)
SELECT (SELECT count(*)::int FROM refreshed) AS upserted,
       (SELECT count(*)::int FROM removed) AS removed`;

/**
 * Recompute the whole district_summaries table from the
 * filed registers.
 * @param {{ query: (text: string) => Promise<{ rows: any[] }> }} client
 * @param {{ log?: (message: string) => void }} [options]
 */
export async function refreshDistrictSummaries(client, { log = () => {} } = {}) {
  await client.query(CREATE_DISTRICT_SUMMARIES_SQL);
  const { rows } = await client.query(REFRESH_DISTRICT_SUMMARIES_SQL);
  const { upserted, removed } = rows[0] ?? { upserted: 0, removed: 0 };
  log(
    `District summaries refreshed — ${upserted} districts filed, ${removed} districts that left the register removed.`,
  );
  return { upserted, removed };
}

// The filing hook: refresh, but never fail the filing
// for it. A refresh failure logs loudly (a stage marker
// where the caller has a progress logger, the plain
// logger otherwise) and the place read falls back to the
// live register for the districts the summary does not
// cover.
/**
 * @param {{ query: (text: string) => Promise<{ rows: any[] }> }} client
 * @param {{ log?: (message: string) => void, progress?: import("./progress.mjs").ProgressLogger | null }} [options]
 */
export async function refreshDistrictSummariesBestEffort(
  client,
  { log = () => {}, progress = null } = {},
) {
  try {
    return await refreshDistrictSummaries(client, { log });
  } catch (error) {
    const note =
      `district summaries refresh failed (${error instanceof Error ? error.message : String(error)}) ` +
      `— the place read falls back to the live register`;
    if (progress) progress.stage(note);
    else log(note);
    return { upserted: 0, removed: 0, failed: true };
  }
}
