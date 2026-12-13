-- Migration 0055 — covering indexes for the suggestion
-- endpoint's district reads (BUG-489, 13 Dec 2026).
--
-- THE DEFECT. The 13 Dec tablespace move put the search
-- tables on the additional disk, which reads ~4x slower
-- than the main disk (random reads ~27 ms against ~7 ms),
-- and the move emptied the OS cache. A cold district
-- read — CM3: ~21,500 picking_index rows plus ~31,300
-- price_paid rows, scattered across ~6,000 heap pages
-- per table — took 75 s on picking_index, and the
-- suggest's 3 s statement timeout kills it first, so
-- the cache can never warm and every district keystroke
-- burns the timeout. The prefix indexes (0035, 0045)
-- find the rows; the heap fetches are the cost.
--
-- THE FIX is a covering index on each of the two
-- tables, carrying every column the district read
-- selects or filters on, so the read is answered
-- index-only from a few hundred contiguous index pages:
--   picking_index (postcode text_pattern_ops, street, paon, saon, town)
--   price_paid (postcode text_pattern_ops, street, paon, saon, locality, town)
-- postcode_cache needs none: its prefix list read
-- measured 2.9 ms. The queries are unchanged and serve
-- identical results; the indexes change only how the
-- matching rows are found.
--
-- THE FORM is the house form: plain CREATE INDEX inside
-- the runner's per-migration transaction, as 0035 and
-- 0045 wrote theirs. CREATE INDEX CONCURRENTLY cannot
-- run inside that transaction. A plain build takes a
-- SHARE lock on each table for its duration — reads
-- continue; writes wait — so this migration is applied
-- when the box is quiet. The server build of these two
-- indexes ran CONCURRENTLY ahead of the migration, so
-- on the play server this file is a no-op (IF NOT
-- EXISTS); the migration is the record that keeps the
-- indexes on every fresh database and in CI.
--
-- DURABILITY. price_paid survives on this migration
-- alone: the sold-prices loader TRUNCATEs and
-- re-inserts the table, which keeps its indexes.
-- picking_index does NOT — the rebuild swaps in a
-- fresh table carrying only its three indexes — so the
-- filing code (loaders/picking-index-filing.mjs) builds
-- the same covering index on the build table and
-- renames it in the swap, and the swap test pins it.

-- THE STATISTICS. The covering index alone was not
-- enough for price_paid: the planner estimated the CM3
-- prefix at 3,174 rows against 31,270 real, so it kept
-- picking the narrow prefix index and its ~28,000 heap
-- fetches over the covering index. The LIKE-prefix
-- estimate rides the postcode histogram, and the
-- default statistics target (100, a 30,000-row sample)
-- is too coarse for a 0.1% district. Target 1000 (a
-- 300,000-row sample) estimates CM3 at 26,422 rows and
-- the planner picks the covering index on both tables
-- (41 ms and 24 ms for the bare CM3 reads, warm). The
-- setting is a column property: it survives price_paid's
-- TRUNCATE-and-reload, and autovacuum re-analyzes with
-- it after every load. picking_index needs the same
-- target set on its build table in the filing code,
-- because the rebuild swaps in a fresh table.
ALTER TABLE price_paid ALTER COLUMN postcode SET STATISTICS 1000;
ALTER TABLE picking_index ALTER COLUMN postcode SET STATISTICS 1000;

CREATE INDEX IF NOT EXISTS picking_index_covering_idx
  ON picking_index (postcode text_pattern_ops, street, paon, saon, town);
CREATE INDEX IF NOT EXISTS price_paid_covering_idx
  ON price_paid (postcode text_pattern_ops, street, paon, saon, locality, town);
