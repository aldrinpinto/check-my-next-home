-- Migration 0054 — the retained-tables registry (retain old copy).
--
-- After a loader switch lands, the old table is kept under a dated
-- name for 24–48 hours while end-to-end tests run and Sentry is
-- watched. If anything is wrong, one named command flips the site
-- back to the old copy; if good, the old copy is dropped. The hold
-- is person-cleared, never a blind timer — and it blocks the next
-- load of the same table until it is cleared.
--
-- This table is the registry for that hold. One row per retained
-- copy:
--   live_table    the table the copy was taken from (price_paid, ...)
--   retained_name the dated copy (price_paid_retained_20261213_143000_ab12 —
--                 dated to the second, with four hex digits so two retains
--                 in the same second never collide on the UNIQUE below)
--   kind          'whole' — the full table, taken before a national
--                 pass swap; 'rows' — the affected rows only, taken
--                 before a monthly-update merge.
--   key_column / key_values
--                 for 'rows': the key the flip-back deletes by
--                 (transaction_id) and the values it deletes
--                 (the update file's guids, as text[]). NULL for
--                 a whole-table retain.
--   edition       the filing's edition (the source_date the new
--                 rows carry); the restored edition on a flip-back
--                 is read off the retained rows themselves.
--   landed        whether the filing the copy was retained for
--                 actually landed. A swap that rolled back leaves
--                 a copy with landed=false — the flip-back refuses
--                 it (there is nothing to flip back to; drop it).
--   status        'held' (standing, blocking the next load),
--                 'restored' (flipped back to, then dropped),
--                 'dropped' (cleared as good).
--   cleared_at / cleared_by
--                 when and by whom the hold was cleared (the
--                 command and the person running it).
--
-- The retained tables themselves are plain heap copies (CREATE
-- TABLE ... AS SELECT): no indexes, no constraints — the flip-back
-- reads them back into the live table, whose own constraints
-- enforce the shape. Their names are dated, never reused, and
-- they live in the same tablespace as the live table they copy.

CREATE TABLE IF NOT EXISTS retained_tables (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  live_table text NOT NULL,
  retained_name text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('whole', 'rows')),
  key_column text,
  key_values text[],
  edition date,
  reason text NOT NULL DEFAULT '',
  landed boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'restored', 'dropped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz,
  cleared_by text
);

CREATE INDEX IF NOT EXISTS retained_tables_live_held_idx
  ON retained_tables (live_table) WHERE status = 'held';
