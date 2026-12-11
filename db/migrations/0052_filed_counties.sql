-- Migration 0052 — the filed counties (BUG-480).
--
-- THE COST: the suggest path's Places group reads the
-- county set with SELECT DISTINCT county over the whole
-- 31.7M-row sales register (6,667 ms measured 11 Dec
-- 2026) — and the suggest route runs it on its bounded
-- session under the 3 s statement timeout, so the scan
-- is cancelled on every keystroke, the cache never
-- warms, and the Places group never serves (BUG-477's
-- central promise failed live; BUG-480).
--
-- THE FIX: file the county set once — one row per
-- county — and read it through an indexed lookup. The
-- refresh (loaders/filed-counties.mjs) recomputes the
-- whole table from the register and runs at the end of
-- the sold-prices filing (national pass and monthly
-- update) and at the end of the golden seed, so a
-- database the migration backfills stays current as the
-- register is re-filed. The set is small and closed
-- (132 counties); a county appears only when the
-- register is re-filed carrying it.

CREATE TABLE IF NOT EXISTS filed_counties (
  county TEXT PRIMARY KEY,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO filed_counties (county)
SELECT DISTINCT county FROM price_paid WHERE county IS NOT NULL
ON CONFLICT (county) DO NOTHING;
