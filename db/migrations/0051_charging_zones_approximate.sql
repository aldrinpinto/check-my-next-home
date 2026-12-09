-- Migration 0051 — the charging-zones approximate-boundary flag (Oxford ZEZ).
--
-- The Oxford Zero Emission Zone (filed by loaders/load-charging-zones.mjs,
-- thirteenth scheme in the register, founder-approved 9 Dec 2026) has no
-- published boundary: Oxfordshire County Council publishes only the street
-- list of the nine pilot streets, so the boundary is hand-drawn from the
-- project's own street geometry and is APPROXIMATE. A home near its edge
-- may be shown inside or outside in error, and the site says so wherever
-- the zone is shown.
--
-- This flag is the filed-data marker for that: true only for a scheme whose
-- boundary was drawn rather than published. The loader sets it from its
-- register (scheme.approximate), the staging table carries it, and the
-- brain reads it to qualify the inside line. Every other scheme files
-- false (the default) — their boundaries are the operators' own published
-- files, unchanged by this migration. The staging table (cz_stage,
-- migration 0048) gains the same column, so the loader's stage INSERT
-- names only columns the migrations define (loader-contracts test).
--
-- The cz_stage change is conditional: the live database never received
-- 0048's second-half staging tables (0048 was extended after its first
-- live application, and the runner does not re-run an applied version),
-- so cz_stage does not exist there — the loader creates it itself, with
-- this column, on its first run (CREATE TABLE IF NOT EXISTS in
-- loaders/load-charging-zones.mjs). On a fresh database 0048 creates it
-- and this block adds the column. Either way the loader's stage INSERT
-- is covered.
--
-- Backward-compatible: the column defaults false, the served code at the
-- previous build does not read it, and the migration runner records the
-- version, so a later deploy re-run is a no-op.

ALTER TABLE charging_zones ADD COLUMN boundary_approximate boolean NOT NULL DEFAULT false;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'cz_stage') THEN
    ALTER TABLE cz_stage ADD COLUMN boundary_approximate boolean NOT NULL DEFAULT false;
  END IF;
END $$;
