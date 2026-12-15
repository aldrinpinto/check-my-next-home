// The staging-table DDL registry (BUG-413).
//
// BUG-413 (3 Dec 2026): the Step-1 disk-replacement prep
// dropped all eight staging tables, and layer 4 failed at
// filed 0 with `relation "flood_climate_stage" does not
// exist` — no loader created its own staging table, and
// migration 0047 is recorded applied, so db:migrate is a
// no-op. The flood loaders never self-created their stage
// tables (the generic loaders do, each in its own filer).
// prepare() in both resume modules now calls
// ensureStageTable below before touching the stage table,
// so a launch can never fail that way again.
//
// THE DDL is the governing migrations' DDL verbatim —
// migration 0047 for the flood stage tables, migration
// 0048 for the generic ones — plus TABLESPACE
// staging_space (the additional disk: staging must never
// grow on the main disk, the BUG-405/409/410 lesson). The
// layer indexes are the migration's own, with no
// tablespace clause (they land in the default tablespace,
// as the BUG-413 recreation did). This file is generated
// from the migrations (see /tmp/gen-stage-tables.mjs) and
// verified field by field by tests/stage-tables.test.ts,
// which re-parses the same migrations independently —
// edit the migrations, regenerate, and the test catches
// any drift. Do not hand-edit a CREATE below.
//
// NOT in this registry, by design:
//   - picking_sales_stage / picking_epc_stage: their DDL
//     lives in picking-index-filing.mjs (migration 0030
//     created them, 0048 only adds seq), and
//     beginPickingStaging creates them before the resume
//     handle — already self-repairing.
//   - the checkpoint tables (flood_loader_checkpoint,
//     loader_checkpoint): not staging tables, and they
//     were not dropped; a missing one is a loud failure.
//   - census_stage: a TEMP table, created per run.
// Gate tables (brownfield_gate_stage, article4_gate_stage)
// ARE here: they are stage tables in migration 0048, and
// their loaders create them directly — the registry
// covers them if a future path ever ensures one.

export const STAGE_TABLESPACE = "staging_space";

// One entry per stage table in migrations 0047/0048:
// the CREATE TABLE (migration DDL + TABLESPACE
// staging_space) and the table's indexes, if any.
/** @type {Record<string, {create: string, indexes: string[]}>} */
export const STAGE_TABLE_DDL = {
  flood_stage: {
    create: `CREATE TABLE IF NOT EXISTS flood_stage (
  layer_type text NOT NULL,
  risk_label text,
  geom geometry(MultiPolygon, 4326) NOT NULL,
  layer_date date,
  detail text,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL,
  UNIQUE (layer_type, seq)
) TABLESPACE staging_space`,
    indexes: [`CREATE INDEX IF NOT EXISTS flood_stage_layer_idx ON flood_stage (layer_type)`],
  },
  flood_climate_stage: {
    create: `CREATE TABLE IF NOT EXISTS flood_climate_stage (
  layer_type text NOT NULL,
  risk_label text,
  geom geometry(MultiPolygon, 4326) NOT NULL,
  layer_date date,
  detail text,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL,
  UNIQUE (layer_type, seq)
) TABLESPACE staging_space`,
    indexes: [
      `CREATE INDEX IF NOT EXISTS flood_climate_stage_layer_idx ON flood_climate_stage (layer_type)`,
    ],
  },
  flood_defences_stage: {
    create: `CREATE TABLE IF NOT EXISTS flood_defences_stage (
  layer_type text NOT NULL,
  asset_id text,
  asset_name text,
  asset_sub_type text,
  protection_type text,
  asset_maintainer text,
  asset_operator text,
  current_condition text,
  design_sop integer,
  design_sop_dqf text,
  current_sop integer,
  water_course_name text,
  last_inspection_date date,
  wkt text,
  seq bigint NOT NULL,
  UNIQUE (layer_type, seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  broadband_stage: {
    create: `CREATE TABLE IF NOT EXISTS broadband_stage (
  postcode text PRIMARY KEY,
  answer jsonb NOT NULL,
  merged boolean NOT NULL DEFAULT false,
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  price_paid_stage: {
    create: `CREATE TABLE IF NOT EXISTS price_paid_stage (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  transaction_id text,
  postcode text,
  price integer,
  sale_date date,
  property_type text,
  new_build boolean,
  tenure text,
  paon text,
  saon text,
  street text,
  locality text,
  town text,
  county text,
  ppd_category text,
  record_status text,
  source_name text,
  source_date date
) TABLESPACE staging_space`,
    indexes: [],
  },
  onspd_stage: {
    create: `CREATE TABLE IF NOT EXISTS onspd_stage (
  postcode text PRIMARY KEY,
  latitude double precision,
  longitude double precision,
  council text,
  ward text,
  region text,
  lsoa_code text,
  msoa_code text,
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  aqma_stage: {
    create: `CREATE TABLE IF NOT EXISTS aqma_stage (
  constraint_type text,
  name text,
  geom geometry(MultiPolygon, 4326),
  source_reference text,
  organisation text,
  quality text,
  detail text,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  health_stage: {
    create: `CREATE TABLE IF NOT EXISTS health_stage (
  ods_code text,
  name text,
  service_type text,
  address text,
  postcode text,
  latitude double precision,
  longitude double precision,
  parent_ods_code text,
  has_emergency_department boolean,
  cqc_service_types text,
  cqc_population_groups text,
  provider_name text,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  nurseries_stage: {
    create: `CREATE TABLE IF NOT EXISTS nurseries_stage (
  urn text,
  name text,
  setting_type text,
  address text,
  postcode text,
  latitude double precision,
  longitude double precision,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  built_up_area_stage: {
    create: `CREATE TABLE IF NOT EXISTS built_up_area_stage (
  constraint_type text,
  name text,
  geom geometry(MultiPolygon, 4326),
  source_reference text,
  organisation text,
  quality text,
  detail text,
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  air_stage: {
    create: `CREATE TABLE IF NOT EXISTS air_stage (
  grid_ref text, year integer, no2 numeric, pm25 numeric, pm10 numeric,
  latitude double precision, longitude double precision,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  noise_stage: {
    create: `CREATE TABLE IF NOT EXISTS noise_stage (
  area_ref text, source_kind text, day_band text, night_band text,
  latitude double precision, longitude double precision,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  company_titles_stage: {
    create: `CREATE TABLE IF NOT EXISTS company_titles_stage (
  title_number text, dataset text, tenure text, property_address text,
  district text, county text, region text, postcode text,
  multiple_address_indicator boolean, price_paid numeric,
  proprietor_name text, company_number text, proprietorship_category text,
  country_incorporated text, date_proprietor_added date,
  additional_proprietor_indicator boolean,
  source_name text, source_date date, retrieved_at timestamptz,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  company_snapshots_stage: {
    create: `CREATE TABLE IF NOT EXISTS company_snapshots_stage (
  company_number text, company_name text, status text, incorporation_date date,
  sic_codes text[], registered_office text,
  source_name text, source_date date, retrieved_at timestamptz,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  osm_places_stage: {
    create: `CREATE TABLE IF NOT EXISTS osm_places_stage (
  osm_id bigint, name text, place_type text, detail text,
  latitude double precision, longitude double precision,
  source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  uc_stage: {
    create: `CREATE TABLE IF NOT EXISTS uc_stage (
  lsoa_code text, lsoa_name text, series text, reference_month date,
  count integer, source_name text,
  seq bigint NOT NULL, UNIQUE (series, seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  benefits_stage: {
    create: `CREATE TABLE IF NOT EXISTS benefits_stage (
  lsoa_code text, lsoa_name text, reference_month date,
  count integer, pct numeric,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  tribunal_building_safety_stage: {
    create: `CREATE TABLE IF NOT EXISTS tribunal_building_safety_stage (
  case_ref text, decision_date date, order_kind text, property_text text,
  postcode text, building_key text, is_single_flat boolean,
  source_url text, source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  industrial_sites_stage: {
    create: `CREATE TABLE IF NOT EXISTS industrial_sites_stage (
  permit_id text, operator text, site_address text, site_postcode text,
  activity_description text, sector text, sub_sector text,
  easting double precision, northing double precision,
  latitude double precision, longitude double precision,
  data_year integer, source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  industrial_site_releases_stage: {
    create: `CREATE TABLE IF NOT EXISTS industrial_site_releases_stage (
  permit_id text, substance text, threshold_kg double precision,
  quantity_kg double precision, below_threshold boolean, data_year integer,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  transport_stage: {
    create: `CREATE TABLE IF NOT EXISTS transport_stage (
  atco_code text, name text, stop_type text,
  latitude double precision, longitude double precision,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  school_destinations_stage: {
    create: `CREATE TABLE IF NOT EXISTS school_destinations_stage (
  urn text, stage text, cohort_year text, version text, cohort_count integer,
  overall double precision, overall_low boolean, education double precision, education_low boolean,
  higher_education double precision, higher_education_low boolean,
  apprenticeships double precision, apprenticeships_low boolean,
  employment double precision, employment_low boolean,
  state text, source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  lsoa_bases_stage: {
    create: `CREATE TABLE IF NOT EXISTS lsoa_bases_stage (
  lsoa_code text, lsoa_name text, residents integer, households integer,
  source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  imd_stage: {
    create: `CREATE TABLE IF NOT EXISTS imd_stage (
  lsoa_code text, lsoa_name text, stats jsonb, imd_decile integer,
  imd_summary text, source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  mobile_stage: {
    create: `CREATE TABLE IF NOT EXISTS mobile_stage (
  laua_name text, laua_norm text PRIMARY KEY, answer jsonb,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  solar_stage: {
    create: `CREATE TABLE IF NOT EXISTS solar_stage (
  cell_ref text, latitude double precision, longitude double precision,
  yield_kwh_per_kwp numeric, irradiation_kwh_m2 numeric,
  peak_power_kwp numeric, system_loss_pct numeric,
  slope_deg numeric, azimuth_deg numeric,
  mounting text, pv_technology text, radiation_db text,
  year_min integer, year_max integer,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  schools_stage: {
    create: `CREATE TABLE IF NOT EXISTS schools_stage (
  urn text, name text, school_type text, phase text,
  age_range_low integer, age_range_high integer,
  address text, postcode text,
  latitude double precision, longitude double precision,
  admissions_policy text, religious_character text,
  la_code text, la_name text, gender text, sixth_form text,
  website text, number_of_pupils integer,
  position_approximate boolean NOT NULL DEFAULT false,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  outcomes_stage: {
    create: `CREATE TABLE IF NOT EXISTS outcomes_stage (
  urn text, rating text, inspection_date date, report_url text,
  latest_event_type text, latest_event_date date,
  ungraded_outcome text, report_card jsonb,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  council_tax_charges_stage: {
    create: `CREATE TABLE IF NOT EXISTS council_tax_charges_stage (
  billing_authority_ons_code text NOT NULL,
  authority_name text NOT NULL,
  nation text NOT NULL CHECK (nation IN ('england', 'wales')),
  tax_year text NOT NULL CHECK (tax_year ~ '^[0-9]{4}-[0-9]{2}$'),
  band_d_area_average_pence integer NOT NULL CHECK (band_d_area_average_pence > 0),
  parish_averaged boolean NOT NULL,
  billing_authority_component_pence integer CHECK (billing_authority_component_pence >= 0),
  county_component_pence integer CHECK (county_component_pence >= 0),
  police_component_pence integer CHECK (police_component_pence >= 0),
  fire_component_pence integer CHECK (fire_component_pence >= 0),
  gla_component_pence integer CHECK (gla_component_pence >= 0),
  combined_authority_component_pence integer CHECK (combined_authority_component_pence >= 0),
  source_name text,
  source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq),
  PRIMARY KEY (billing_authority_ons_code, tax_year),
  CHECK (
    nation = 'england'
    OR (
      county_component_pence IS NULL
      AND gla_component_pence IS NULL
      AND combined_authority_component_pence IS NULL
    )
  ),
  CHECK (
    gla_component_pence IS NULL
    OR billing_authority_ons_code LIKE 'E09000%'
  ),
  CHECK (
    COALESCE(billing_authority_component_pence, 0)
      + COALESCE(county_component_pence, 0)
      + COALESCE(police_component_pence, 0)
      + COALESCE(fire_component_pence, 0)
      + COALESCE(gla_component_pence, 0)
      + COALESCE(combined_authority_component_pence, 0)
    <= band_d_area_average_pence + 1
  )
) TABLESPACE staging_space`,
    indexes: [],
  },
  epc_stage: {
    create: `CREATE TABLE IF NOT EXISTS epc_stage (
  postcode text, answer jsonb NOT NULL, skipped integer NOT NULL DEFAULT 0,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  crime_stage: {
    create: `CREATE TABLE IF NOT EXISTS crime_stage (
  postcode text, answer jsonb NOT NULL,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  crime_national_stage: {
    create: `CREATE TABLE IF NOT EXISTS crime_national_stage (
  month text, england_total integer,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  street_lines_stage: {
    create: `CREATE TABLE IF NOT EXISTS street_lines_stage (
  osm_id bigint PRIMARY KEY, name text, highway text NOT NULL,
  geom geometry(LineString, 4326) NOT NULL,
  source_name text NOT NULL, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  sold_prices_legacy_stage: {
    create: `CREATE TABLE IF NOT EXISTS sold_prices_legacy_stage (
  seq bigint NOT NULL, transaction_id text, postcode text, price integer,
  sale_date date, property_type text, new_build boolean, tenure text,
  paon text, saon text, street text, locality text, town text, county text,
  ppd_category text, record_status text, source_name text, source_date date,
  UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  phi_stage: {
    create: `CREATE TABLE IF NOT EXISTS phi_stage (
  constraint_type text, name text, geom geometry(MultiPolygon, 4326),
  source_reference text, organisation text, quality text, detail text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  nature_stage: {
    create: `CREATE TABLE IF NOT EXISTS nature_stage (
  layer text NOT NULL,
  constraint_type text, name text, geom geometry(MultiPolygon, 4326),
  source_reference text, organisation text, quality text, detail text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (layer, seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  heritage_listed_stage: {
    create: `CREATE TABLE IF NOT EXISTS heritage_listed_stage (
  list_entry_id text, name text, grade text, address text, postcode text,
  latitude double precision, longitude double precision,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  heritage_polygon_stage: {
    create: `CREATE TABLE IF NOT EXISTS heritage_polygon_stage (
  constraint_type text, name text, geom geometry(MultiPolygon, 4326),
  source_reference text, organisation text, quality text, detail text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  greenspace_stage: {
    create: `CREATE TABLE IF NOT EXISTS greenspace_stage (
  osm_id bigint, name text, point_role text,
  latitude double precision, longitude double precision,
  source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  ev_stage: {
    create: `CREATE TABLE IF NOT EXISTS ev_stage (
  registry_id text, name text, lat double precision, lon double precision,
  operator text, connector_types text, charging_speed text, detail jsonb,
  source_name text, source_date date,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  brownfield_stage: {
    create: `CREATE TABLE IF NOT EXISTS brownfield_stage (
  reference text, organisation_entity text, site_address text,
  hectares double precision, planning_permission_status text,
  minimum_net_dwellings integer, maximum_net_dwellings integer,
  site_plan_url text, latitude double precision, longitude double precision,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  brownfield_gate_stage: {
    create: `CREATE TABLE IF NOT EXISTS brownfield_gate_stage (
  organisation_entity text, current_sites integer,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now()
) TABLESPACE staging_space`,
    indexes: [],
  },
  organisation_bridge_stage: {
    create: `CREATE TABLE IF NOT EXISTS organisation_bridge_stage (
  council_name text, organisation_entity text,
  local_authority_district text, organisation_name text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  planning_areas_stage: {
    create: `CREATE TABLE IF NOT EXISTS planning_areas_stage (
  constraint_type text, name text, geom geometry(MultiPolygon, 4326),
  source_reference text, organisation text, quality text, detail text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  article4_gate_stage: {
    create: `CREATE TABLE IF NOT EXISTS article4_gate_stage (
  organisation_entity text, current_areas integer, areas_with_geometry integer,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now()
) TABLESPACE staging_space`,
    indexes: [],
  },
  green_belt_stage: {
    create: `CREATE TABLE IF NOT EXISTS green_belt_stage (
  constraint_type text, name text, geom geometry(MultiPolygon, 4326),
  source_reference text, organisation text, quality text, detail text,
  source_name text, source_date date,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
  cz_stage: {
    create: `CREATE TABLE IF NOT EXISTS cz_stage (
  scheme_key text PRIMARY KEY, name text, family text, class text,
  operator text, in_force_date date, checker_url text,
  geom geometry(MultiPolygon, 4326),
  source_name text, source_date date, terms_note text,
  loaded_at timestamptz NOT NULL DEFAULT now(),
  geom_hash text,
  seq bigint NOT NULL, UNIQUE (seq)
) TABLESPACE staging_space`,
    indexes: [],
  },
};

// Ensure a loader's staging table exists before use.
// The existence check comes first: a table that is there
// — including one whose DDL lives outside this registry
// (picking_sales_stage / picking_epc_stage, created by
// beginPickingStaging before the resume handle, and the
// TEMP stg_council_tax_charges, which never reaches
// prepare()) — is left alone, no registry lookup, no
// throw. Only a MISSING table consults the registry: it
// is recreated from the registry DDL (migration schema, in
// staging_space) with its indexes, and the recreation is
// logged loudly so a missing-table event is visible in the
// run log rather than silent. A missing table with no
// registry entry fails loudly instead: the registry must
// cover every stage table a loader can name, and a silent
// skip would only move the failure to the first INSERT —
// and inventing a schema for an unknown table would be
// worse than failing.
/**
 * @param {any} client
 * @param {string} stageTable
 * @param {import("./progress.mjs").ProgressLogger | null} [progress]
 * @returns {Promise<{created: boolean}>}
 */
export async function ensureStageTable(client, stageTable, progress = null) {
  const { rows } = await client.query("SELECT to_regclass($1) AS oid", [`public.${stageTable}`]);
  if (rows[0]?.oid) return { created: false };
  const entry = STAGE_TABLE_DDL[stageTable];
  if (!entry) {
    throw new Error(
      `stage table "${stageTable}" is missing and has no registry entry — add its CREATE TABLE (from the governing migration) to loaders/stage-tables.mjs (BUG-413)`,
    );
  }
  await client.query(entry.create);
  for (const index of entry.indexes) await client.query(index);
  progress?.stage(
    `staging table ${stageTable} was missing — recreated it in ${STAGE_TABLESPACE} from the migration DDL · the next run will not fail here (BUG-413)`,
  );
  return { created: true };
}
