-- Check My Next Home — migration 0058: the organisation bridge
-- (plan step M12.10(b), BUG-506).
--
-- The brownfield and Article 4 supplier gates are keyed by the
-- platform's organisation entity; the postcode directory
-- carries only the council's NAME, and no filed table bridged
-- the two — so both gates were hardcoded stubs that always
-- answered false, and every absence served "not published".
-- This table is the bridge (the platform's published
-- organisation register): one row per current local authority,
-- joining the directory council name to the platform entity on
-- the ONS local-authority district code. The join is on the
-- code, never on the platform's own name ("London Borough of
-- Hackney" is not the directory's "Hackney").
--
-- Source: planning.data.gov.uk local-authority bulk CSV
-- (Open Government Licence v3.0), joined to the ONSPD
-- local-authority-district names lookup — the same lookup the
-- postcodes loader files the directory council name from, so
-- the bridge's names are byte-identical to postcode_cache's.
-- Filed by loaders/load-organisation-bridge.mjs (quarterly).
-- Ended authorities are excluded by the loader, as are
-- authorities that are not districts at all (county
-- councils, combined authorities, the Greater London
-- Authority — no postcode's directory council is one of
-- them); a current district with no district name is a
-- contract failure. Two district codes were reissued by the
-- ONS in April 2025 (Barnsley E08000016 -> E08000038,
-- Sheffield E08000019 -> E08000039) while the platform's
-- register still carries the old codes; the loader maps them
-- (DISTRICT_REISSUES, removed as the register updates).

CREATE TABLE organisation_bridge (
  council_name text PRIMARY KEY,
  organisation_entity text NOT NULL,
  local_authority_district text NOT NULL,
  organisation_name text,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now()
);

-- The bridge loader's persistent stage table (migration 0048
-- pattern): the loader re-asserts it inline with the
-- staging_space tablespace, a no-op once this migration has
-- run.
CREATE TABLE organisation_bridge_stage (
  council_name text, organisation_entity text,
  local_authority_district text, organisation_name text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
);
