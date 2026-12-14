-- Migration 0057 — London planning applications (Phase 1,
-- 13 Dec 2026; design doc
-- ~/workspace/qa-cmnh/LONDON-PLANNING-BUILD-DESIGN-2026-12-13.md).
--
-- THE FILING. London is the one region with a live
-- planning-applications feed — the Greater London
-- Authority's Planning London Datahub (1,312,285
-- applications; the last 3 years 303,478) — so London
-- homes get the filed answer and everywhere else keeps
-- the D14/D31 hand-off. The loader
-- (loaders/load-planning-london.mjs) pulls the 3-year
-- window and files it here; the report layer
-- (lib/area-bundle.ts buildPlanningApplications) serves
-- it behind the LONDON_PLANNING_ENABLED kill switch,
-- falling back to the hand-off when the flag is off or
-- nothing is filed.
--
-- THE NUMBER. 0056 is taken by the BUG-491 pairs-index
-- migration (separate tree, same push queue); this file
-- is 0057 so the two land in order.
--
-- THE FORM is the house form: plain CREATE TABLE inside
-- the runner's per-migration transaction. No TABLESPACE
-- clause — no migration carries one, and the checks
-- database has no national_space, so a clause here
-- would break CI. The live table lands on
-- national_space through the loader's build table
-- (loaders/load-planning-london.mjs creates it with
-- TABLESPACE national_space); the swap renames it into
-- place, so the served table sits on the additional
-- disk while the migration stays the plain record every
-- fresh database and CI run.
--
-- THE TABLES. planning_london_applications is the live
-- table; planning_london_applications_build is the
-- loader's build table (the picking-filing pattern — a
-- failed load never leaves a half table live; the swap
-- renames build to live and drops the retired copy).
-- The build table carries the same columns so the
-- loader-contracts schema check sees every INSERT the
-- loader makes; the loader also creates it IF NOT
-- EXISTS, so it works on a database this migration has
-- not yet reached (the crime_stage precedent,
-- migration 0048). planning_london_borough_links is the
-- seeded register-search table (R6): one row per
-- borough, keyed to the Datahub's own lpa_name
-- spellings — a link fix is data, not a deploy.
--
-- THE RECORD. raw carries the full Datahub record, so
-- a presentation change never needs a re-load.
-- junk_centroid flags the one junk point
-- (49.766807, -7.55716 — sea off Cornwall, 10.6% of the
-- slice): filed anyway (R8), findable by UPRN for the
-- own-list, naturally outside any 500 m London radius.
-- site_key drives the report layer's site grouping
-- (R4): the UPRN where present, else the normalised
-- street + site number + postcode.
-- decision_norm is the R7 plain-words decision;
-- decision_raw and status_raw keep the source values,
-- and unmapped values are logged by the loader and
-- rendered raw, never silently dropped.

CREATE TABLE IF NOT EXISTS planning_london_applications (
  reference text NOT NULL,
  borough text NOT NULL,
  category text NOT NULL,
  decision_raw text,
  decision_norm text NOT NULL,
  status_raw text,
  valid_date date NOT NULL,
  decision_date date,
  description text,
  uprn text,
  postcode text,
  centroid geometry(Point, 4326) NOT NULL,
  junk_centroid boolean NOT NULL DEFAULT false,
  street text,
  site_number text,
  source_url text,
  register_search_url text NOT NULL,
  site_key text NOT NULL,
  is_s106 boolean NOT NULL DEFAULT false,
  raw jsonb NOT NULL,
  last_updated timestamptz,
  loaded_at timestamptz NOT NULL,
  UNIQUE (borough, reference)
);

CREATE TABLE IF NOT EXISTS planning_london_applications_build (
  reference text NOT NULL,
  borough text NOT NULL,
  category text NOT NULL,
  decision_raw text,
  decision_norm text NOT NULL,
  status_raw text,
  valid_date date NOT NULL,
  decision_date date,
  description text,
  uprn text,
  postcode text,
  centroid geometry(Point, 4326) NOT NULL,
  junk_centroid boolean NOT NULL DEFAULT false,
  street text,
  site_number text,
  source_url text,
  register_search_url text NOT NULL,
  site_key text NOT NULL,
  is_s106 boolean NOT NULL DEFAULT false,
  raw jsonb NOT NULL,
  last_updated timestamptz,
  loaded_at timestamptz NOT NULL,
  -- The resume's staging seq (the picking-stage
  -- precedent): the loader stages pages into this table
  -- with a checkpoint, so a killed run resumes from the
  -- last staged page. It rides the swap into the live
  -- table — a harmless extra column the serving read
  -- never selects — and the next load's build table is
  -- created fresh with it.
  seq bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS planning_london_borough_links (
  borough text PRIMARY KEY,
  register_search_url text NOT NULL
);

CREATE INDEX IF NOT EXISTS planning_london_applications_centroid_idx
  ON planning_london_applications USING GIST (centroid);
CREATE INDEX IF NOT EXISTS planning_london_applications_uprn_idx
  ON planning_london_applications (uprn);
CREATE INDEX IF NOT EXISTS planning_london_applications_borough_date_idx
  ON planning_london_applications (borough, valid_date);

-- The borough register-search pages (R6), from the GLA's
-- own "London's planning authorities" page, keyed to the
-- Datahub's lpa_name spellings (the GLA's "and" forms do
-- NOT match — Kensington & Chelsea, Hammersmith &
-- Fulham, Richmond, Kingston, Barking & Dagenham).
-- 33 rows: the 32 boroughs + the City of London. The
-- GLA page counts 34 authorities; the 34th is a
-- development corporation (LLDC / OPDC) under whose
-- name no Datahub records were found — the loader logs
-- any unmapped lpa_name at load and falls back to the
-- GLA page, never a null link. This seed mirrors
-- BOROUGH_LINKS in loaders/planning-london-classify.mjs
-- (tests/planning-london-classify.test.ts pins the two
-- to each other).
INSERT INTO planning_london_borough_links (borough, register_search_url) VALUES
  ('Barking & Dagenham', 'http://paplan.lbbd.gov.uk/online-applications/'),
  ('Barnet', 'https://publicaccess.barnet.gov.uk/online-applications/'),
  ('Bexley', 'http://pa.bexley.gov.uk/online-applications/'),
  ('Brent', 'https://www.brent.gov.uk/services-for-residents/planning-and-building-control/planning-and-building-control-searches/'),
  ('Bromley', 'https://searchapplications.bromley.gov.uk/onlineapplications/'),
  ('Camden', 'http://planningrecords.camden.gov.uk/Northgate/PlanningExplorer17/GeneralSearch.aspx'),
  ('City of London', 'http://www.planning2.cityoflondon.gov.uk/online-applications/'),
  ('Croydon', 'http://publicaccess.croydon.gov.uk/online-applications/'),
  ('Ealing', 'http://www.pam.ealing.gov.uk/portal/servlets/ApplicationSearchServlet'),
  ('Enfield', 'http://planningandbuildingcontrol.enfield.gov.uk/online-applications/'),
  ('Greenwich', 'http://publicaccess.royalgreenwich.gov.uk/online-applications/'),
  ('Hackney', 'http://planning.hackney.gov.uk/Northgate/PlanningExplorer/generalsearch.aspx'),
  ('Hammersmith & Fulham', 'http://public-access.lbhf.gov.uk/online-applications/'),
  ('Haringey', 'http://www.planningservices.haringey.gov.uk/portal/servlets/ApplicationSearchServlet'),
  ('Harrow', 'http://www.harrow.gov.uk/planningsearch/lg/plansearch.page?org.apache.shale.dialog.DIALOG_NAME=planningsearch&Param=lg.Planning&searchType=quick'),
  ('Havering', 'http://planning.havering.gov.uk/portal/page?_pageid=33,1026&_dad=portal&_schema=PORTAL'),
  ('Hillingdon', 'http://planning.hillingdon.gov.uk/OcellaWeb/planningSearch'),
  ('Hounslow', 'http://planning.hounslow.gov.uk/planning_user_accept.aspx?cookieCheck=true'),
  ('Islington', 'http://www.islington.gov.uk/services/planning/applications/comment/Pages/planning-search.aspx#header'),
  ('Kensington & Chelsea', 'https://www.rbkc.gov.uk/planning/searches/default.aspx?adv=1#advancedSearch'),
  ('Kingston', 'http://www6.kingston.gov.uk/propertyServices/planning/Search'),
  ('Lambeth', 'http://planning.lambeth.gov.uk/online-applications/'),
  ('Lewisham', 'http://planning.lewisham.gov.uk/online-applications/'),
  ('Merton', 'http://planning.merton.gov.uk/Northgate/PlanningExplorerAA/GeneralSearch.aspx'),
  ('Newham', 'https://pa.newham.gov.uk/online-applications/search.do?action=simple&searchType=Application'),
  ('Redbridge', 'http://planning.redbridge.gov.uk/swiftlg/apas/run/wphappcriteria.display'),
  ('Richmond', 'http://www2.richmond.gov.uk/PlanData2/Planning_Search.aspx'),
  ('Southwark', 'http://planbuild.southwark.gov.uk:8190/online-applications/'),
  ('Sutton', 'http://gis.sutton.gov.uk/FASTWEB/welcome.asp'),
  ('Tower Hamlets', 'https://development.towerhamlets.gov.uk/online-applications/'),
  ('Waltham Forest', 'http://planning.walthamforest.gov.uk/Planning/lg/plansearch.page?org.apache.shale.dialog.DIALOG_NAME=gfplanningsearch&Param=APP.Planning'),
  ('Wandsworth', 'https://planning1.wandsworth.gov.uk/Northgate/PlanningExplorer/GeneralSearch.aspx'),
  ('Westminster', 'http://idoxpa.westminster.gov.uk/online-applications/')
ON CONFLICT (borough) DO NOTHING;
