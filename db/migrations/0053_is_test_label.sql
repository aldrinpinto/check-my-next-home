-- Migration 0053 — the is_test label on the small business tables.
--
-- THE RULE: one boolean, is_test, on every small table the site
-- writes business data into. The site stamps it itself from its
-- own environment (lib/server/test-environment.ts): the play site
-- and local builds stamp test on every write; the live site stamps
-- real, except an admin test which stamps test. The admin counts
-- ignore test rows by default, so the founder's own testing never
-- inflates the real figures — and the test rows stay visible
-- through the test/real view.
--
-- test_order is NOT touched: it is Stripe's payment-mode fact
-- (migration 0046 — a test-mode payment), while is_test is the
-- data fact. They agree on play (both true) and on a real live
-- order (both false); they differ for a live admin test (a real
-- payment, is_test true, test_order false).
--
-- THE BACKFILL: every row standing today is play data — the
-- database has never served a live order — so every existing row
-- backfills to true. A row created after this migration carries
-- the stamp its own write gave it.
--
-- search_counts and search_last_type are AGGREGATE shelves (one
-- row per bucket/counter, one row per postcode). A plain boolean
-- on those rows would mix test and real searches in one row, so
-- the test label joins the upsert key: search_counts' primary key
-- becomes (bucket, counter, search_type, postcode, street_key,
-- is_test) and search_last_type's becomes (postcode, is_test).
-- The backfill keeps every existing row unique under the wider
-- key (each old key carried exactly one row, all stamped true).
-- The checks' "no test split" limit (migration 0044's header) is
-- superseded by this: a check serve knows its own environment.

ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE report_deliveries ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE fulfilment_claims ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE gift_tokens ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE payment_events ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE payment_refunds ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE order_delivery_log ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE journey_events ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE journey_event_alerts ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE resolve_records ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
-- licence_keys and reports carry no app-code writer (migration
-- 0001 legacy tables); the column lands for uniformity, so a
-- future writer stamps the same way and no table is the exception.
ALTER TABLE licence_keys ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

-- The aggregate shelves join the test label to their keys.
ALTER TABLE search_counts ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
ALTER TABLE search_last_type ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

-- Backfill: everything standing today is play data.
UPDATE orders SET is_test = true;
UPDATE report_deliveries SET is_test = true;
UPDATE fulfilment_claims SET is_test = true;
UPDATE gift_tokens SET is_test = true;
UPDATE payment_events SET is_test = true;
UPDATE payment_refunds SET is_test = true;
UPDATE order_delivery_log SET is_test = true;
UPDATE contact_messages SET is_test = true;
UPDATE reports SET is_test = true;
UPDATE journey_events SET is_test = true;
UPDATE journey_event_alerts SET is_test = true;
UPDATE resolve_records SET is_test = true;
UPDATE licence_keys SET is_test = true;
UPDATE search_counts SET is_test = true;
UPDATE search_last_type SET is_test = true;

-- The wider keys, after the backfill (no NULLs can stand in a
-- key column: every column here is NOT NULL, and the backfill
-- above stamped every row).
ALTER TABLE search_counts DROP CONSTRAINT search_counts_pkey;
ALTER TABLE search_counts ADD PRIMARY KEY (bucket, counter, search_type, postcode, street_key, is_test);
ALTER TABLE search_last_type DROP CONSTRAINT search_last_type_pkey;
ALTER TABLE search_last_type ADD PRIMARY KEY (postcode, is_test);
