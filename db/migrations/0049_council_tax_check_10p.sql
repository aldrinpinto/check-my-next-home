-- Migration 0049 — widen the council-tax components CHECK from +1p to
-- +10p (BUG-426).
--
-- THE DEFECT (BUG-426, 8 Dec 2026): the national council-tax filing
-- stopped at 200 of 318 authorities — Spelthorne's row (E07000213)
-- was refused by council_tax_charges_check2, the CHECK migration
-- 0014 put on council_tax_charges (and migration 0048 repeated on
-- council_tax_charges_stage): the six filed components must sum to
-- no more than the area average Band D + 1p. Spelthorne's
-- components sum to 252,649p against an area Band D of 252,644p —
-- 5p over — inside the founder-ruled ±10p Spelthorne exception
-- (28 Nov 2026), outside the CHECK's 1p. The loader's own 1p
-- reconciliation gate already proves every other authority sits
-- within +1p, so the CHECK is the only thing contradicting the
-- exception. Nothing was filed: the live table still holds only
-- the 13 seed authorities.
--
-- THE FIX (founder's word, option A, 8 Dec 2026) widens the
-- CHECK's tolerance from +1p to +10p on BOTH tables — the live
-- table and the stage table the failed run left behind with 200
-- rows (checkpoint 200, edition 2026-27). The stage must be
-- widened too or the resume still fails at the same row.
--
-- THE NAME SPLIT (the CI failure on the first version of this
-- migration, 8 Dec 2026): the stage table's CHECK does NOT carry
-- the same name on every database. On live it is
-- council_tax_charges_check2 — the loader LIKE-created the stage
-- from the live table, copying the constraint name (verified in
-- pg_constraint on the live database). On a fresh database it is
-- council_tax_charges_stage_check2 — migration 0048's anonymous
-- CHECK, auto-named by PostgreSQL (verified against a fresh
-- PGlite database). The first version of this migration dropped
-- only council_tax_charges_check2 on the stage, so CI's fresh
-- database failed with: constraint
-- "council_tax_charges_check2" of relation
-- "council_tax_charges_stage" does not exist. This version drops
-- IF EXISTS both stage names, then adds the named +10p CHECK on
-- both tables, so it applies on either shape. After it, both
-- tables carry the CHECK under the one name
-- council_tax_charges_check2.
--
-- The loader's 1p gate is untouched: it still holds every other
-- authority to the penny, and the CHECK stays a backstop against
-- gross errors. The +10p bound is the founder-ruled exception,
-- not a looser one: an 11p gap still fails. (db/prove.mjs proves
-- all three points against a real database;
-- tests/load-council-tax.test.ts pins the migration text and the
-- arithmetic.)
--
-- KNOWN REMAINDER: loaders/stage-tables.mjs (the BUG-413
-- registry) still carries the stage CREATE with +1p — its
-- header forbids hand-editing (it is generated from the
-- migrations, and the generator is gone), and its test pins
-- it to migration 0048. It is unreachable for council tax:
-- the loader LIKE-creates the stage from the live table
-- before prepare(), so ensureStageTable never recreates it.
-- If the registry is ever regenerated, it must pick up +10p.

ALTER TABLE council_tax_charges DROP CONSTRAINT council_tax_charges_check2;
ALTER TABLE council_tax_charges ADD CONSTRAINT council_tax_charges_check2 CHECK (
  COALESCE(billing_authority_component_pence, 0)
    + COALESCE(county_component_pence, 0)
    + COALESCE(police_component_pence, 0)
    + COALESCE(fire_component_pence, 0)
    + COALESCE(gla_component_pence, 0)
    + COALESCE(combined_authority_component_pence, 0)
  <= band_d_area_average_pence + 10
);

ALTER TABLE council_tax_charges_stage DROP CONSTRAINT IF EXISTS council_tax_charges_check2;
ALTER TABLE council_tax_charges_stage DROP CONSTRAINT IF EXISTS council_tax_charges_stage_check2;
ALTER TABLE council_tax_charges_stage ADD CONSTRAINT council_tax_charges_check2 CHECK (
  COALESCE(billing_authority_component_pence, 0)
    + COALESCE(county_component_pence, 0)
    + COALESCE(police_component_pence, 0)
    + COALESCE(fire_component_pence, 0)
    + COALESCE(gla_component_pence, 0)
    + COALESCE(combined_authority_component_pence, 0)
  <= band_d_area_average_pence + 10
);
