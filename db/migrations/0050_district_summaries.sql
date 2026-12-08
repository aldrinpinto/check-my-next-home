-- Migration 0050 — the district summaries (BUG-177, performance
-- stack proposal 1).
--
-- THE COST (PERF-AUDIT.md, 23 Nov 2026): the place page's
-- districtAreas read (lib/server/places.ts) scans the sales
-- register per view — five serial split_part scans over
-- price_paid (31.6M rows) and picking_index (25M rows) for
-- every district a place page names. The reads are the
-- place page's own cost, paid on every view.
--
-- THE FIX: file the per-district summary once, when the
-- register is filed, and read it through an indexed lookup.
-- One row per outward district: the localities and towns
-- with their filing counts (towns merged across both
-- registers, exactly as the read merges them), the
-- district's filed counties, and the smallest filed
-- postcode with a locality (the bridge line's example).
-- The refresh (loaders/district-summaries.mjs) recomputes
-- the whole table from the filed registers and runs at the
-- end of the sold-prices national pass, the monthly update
-- and the picking-index filing. The read keeps the live
-- register queries as the fallback for districts with no
-- summary row (seeded/golden data, or a register filed
-- before the summary existed), so the summary is a fast
-- path, never a correctness gate.
--
-- The composition stays at read time: cleanSettlements and
-- the BUG-317 post-town rule run over the summary's
-- inputs exactly as they ran over the live rows.

CREATE TABLE IF NOT EXISTS district_summaries (
  outward TEXT PRIMARY KEY,
  -- [{ name, filings }] — localities as filed in price_paid.
  localities JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- [{ name, filings }] — towns as filed in price_paid and
  -- picking_index, counts summed across both registers.
  towns JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- [name] — the district's filed counties.
  counties JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The smallest filed postcode with a locality, or null
  -- where the district files no locality.
  example_postcode TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
