// Check My Next Home — the map-brain proof (plan step M3.4).
//
// Proves, against a real PostgreSQL + PostGIS database, that:
//   1. PostGIS is switched on.
//   2. All 20 shelves from the Technical Plan's Section 2 list exist.
//   3. A nearest-point query returns the right nearest point for a
//      known location, at a sane distance (the Technical Plan's
//      Week 5 test, in miniature).
//   4. A point-in-polygon query finds the flood shape covering a
//      point, and not one that doesn't (the Weeks 9–10 test, in
//      miniature).
//
// Every test row is inserted inside one transaction that is rolled
// back at the end, so the proof leaves the database exactly as it
// found it. Run it with: npm run db:prove (DATABASE_URL as in
// db/migrate.mjs). Exits non-zero on the first failed proof.

import pg from "pg";

import { rebuildPickingPlaces, rebuildPickingStreets } from "../loaders/picking-index-filing.mjs";

const EXPECTED_TABLES = [
  "postcode_cache",
  "price_paid",
  "reports",
  "licence_keys",
  "schools",
  "ofsted_outcomes",
  "nurseries",
  "health_points",
  "cqc_ratings",
  "greenspace_points",
  "osm_points",
  "transport_stops",
  "air_grid",
  "noise_summary",
  "flood_layers",
  "planning_layers",
  "listed_buildings",
  "neighbourhood_stats",
  "ev_points",
  "council_tax_charges",
];

// A test location in Hatfield Peverel, Essex (the project's golden
// test area). The two test schools sit 0.01 degrees of latitude
// (~1.1 km) and 1 degree (~111 km) north of it.
const HOME = { latitude: 51.7566, longitude: 0.5813 };
const NEAR = { latitude: 51.7666, longitude: 0.5813 };
const FAR = { latitude: 52.7566, longitude: 0.5813 };

function assert(condition, message) {
  if (!condition) {
    throw new Error(`PROOF FAILED: ${message}`);
  }
  console.log(`proof ok — ${message}`);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set — see .env.example (Key K6).");
  process.exit(1);
}

const client = new pg.Client({ connectionString });

try {
  await client.connect();
  await client.query("BEGIN");

  const version = await client.query("SELECT postgis_version() AS v");
  assert(version.rows[0].v, `PostGIS is on (version ${version.rows[0].v})`);

  const tables = await client.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
  );
  const present = new Set(tables.rows.map((row) => row.table_name));
  const missing = EXPECTED_TABLES.filter((table) => !present.has(table));
  assert(missing.length === 0, `all 20 shelves exist (missing: ${missing.join(", ") || "none"})`);

  await client.query(
    "INSERT INTO schools (urn, name, latitude, longitude) VALUES ('PROOF-NEAR', 'Proof near school', $1, $2), ('PROOF-FAR', 'Proof far school', $3, $4)",
    [NEAR.latitude, NEAR.longitude, FAR.latitude, FAR.longitude],
  );
  const nearest = await client.query(
    `SELECT urn,
            ST_Distance(
              geom::geography,
              ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
            ) AS metres
       FROM schools
      WHERE urn IN ('PROOF-NEAR', 'PROOF-FAR')
      ORDER BY geom <-> ST_SetSRID(ST_MakePoint($1, $2), 4326)
      LIMIT 1`,
    [HOME.longitude, HOME.latitude],
  );
  assert(nearest.rows[0].urn === "PROOF-NEAR", "nearest-point query returns the near school");
  const metres = Number(nearest.rows[0].metres);
  assert(
    metres > 900 && metres < 1400,
    `nearest distance is sane (${Math.round(metres)} m for 0.01 degrees of latitude)`,
  );

  await client.query(
    `INSERT INTO flood_layers (layer_type, risk_label, geom)
     VALUES ('river_sea', 'Zone 2',
             ST_Multi(ST_MakeEnvelope($1, $2, $3, $4, 4326)))`,
    [HOME.longitude - 0.01, HOME.latitude - 0.01, HOME.longitude + 0.01, HOME.latitude + 0.01],
  );
  const covering = await client.query(
    `SELECT count(*)::int AS n
       FROM flood_layers
      WHERE layer_type = 'river_sea'
        AND ST_Covers(geom, ST_SetSRID(ST_MakePoint($1, $2), 4326))`,
    [HOME.longitude, HOME.latitude],
  );
  assert(covering.rows[0].n === 1, "point-in-polygon finds the flood shape over the test home");
  const notCovering = await client.query(
    `SELECT count(*)::int AS n
       FROM flood_layers
      WHERE layer_type = 'river_sea'
        AND ST_Covers(geom, ST_SetSRID(ST_MakePoint($1, $2), 4326))`,
    [FAR.longitude, FAR.latitude],
  );
  assert(notCovering.rows[0].n === 0, "point-in-polygon correctly excludes the far point");

  // ---- Street suggestions (M7.15C, migration 0031).
  // The fuzzy tier's foundations, proved against the
  // real database: the extension is on, the pinned
  // threshold separates the prep's witness pair from an
  // unrelated street, and the filing machinery's rebuild
  // derives the street table at its ruled grain.
  const trgm = await client.query("SELECT 1 AS ok FROM pg_extension WHERE extname = 'pg_trgm'");
  assert(trgm.rows.length === 1, "pg_trgm extension is on (migration 0031)");

  const sims = await client.query(
    `SELECT similarity('BUGDALE RISE', 'BIRKDALE RISE') AS hit,
            similarity('BUGDALE RISE', 'BIRKDALE ROAD') AS miss`,
  );
  const hit = Number(sims.rows[0].hit);
  const miss = Number(sims.rows[0].miss);
  assert(
    hit >= 0.4,
    `the witness misspelling clears the pinned 0.4 threshold (BUGDALE RISE ~ BIRKDALE RISE = ${hit.toFixed(4)})`,
  );
  assert(
    miss < 0.4,
    `an unrelated street stays below it (BUGDALE RISE ~ BIRKDALE ROAD = ${miss.toFixed(4)})`,
  );

  await client.query(
    `INSERT INTO picking_index (postcode, paon, saon, street, town, home_key, sources, sales_edition, epc_edition)
     VALUES ('CM3 2JT', '19', NULL, 'BIRKDALE RISE', 'CHELMSFORD', '19||BIRKDALE RISE', ARRAY['sales'], 'proof', NULL),
            ('CM3 2JT', '21', NULL, 'BIRKDALE RISE', 'CHELMSFORD', '21||BIRKDALE RISE', ARRAY['sales'], 'proof', NULL),
            ('CM3 2JU', '31', NULL, 'BIRKDALE RISE', 'CHELMSFORD', '31||BIRKDALE RISE', ARRAY['sales'], 'proof', NULL)`,
  );
  await rebuildPickingStreets(client);
  const streets = await client.query(
    `SELECT street_norm, town, town_norm, postcode, home_count
       FROM picking_streets
      WHERE street_norm = 'BIRKDALE RISE'
      ORDER BY postcode`,
  );
  assert(streets.rows.length === 2, "the street rebuild files one row per (street, postcode)");
  assert(
    streets.rows[0].postcode === "CM3 2JT" &&
      streets.rows[0].home_count === 2 &&
      streets.rows[0].town === "CHELMSFORD" &&
      streets.rows[0].town_norm === "CHELMSFORD",
    "the street row carries its town and home count (CM3 2JT: 2 homes)",
  );
  assert(
    streets.rows[1].postcode === "CM3 2JU" && streets.rows[1].home_count === 1,
    "the same street in a second postcode is its own row (CM3 2JU: 1 home)",
  );
  // set_limit is session state; the proof's connection
  // ends with the process, so nothing leaks past it.
  await client.query("SELECT set_limit(0.4)");
  const fuzzy = await client.query(
    "SELECT street_norm FROM picking_streets WHERE street_norm % 'BUGDALE RISE'",
  );
  assert(
    fuzzy.rows.some((row) => row.street_norm === "BIRKDALE RISE"),
    "the % operator at the pinned limit offers the real street for the misspelling",
  );

  // ---- Place suggestions (M7.15D, migration 0032).
  // The same foundations for the Places group: the
  // plan's witness pair separates at the same pinned
  // 0.4 (the transposition clears it, the nearest
  // unrelated real town stays below), the filing
  // machinery's rebuild derives the place table at its
  // ruled grain from the very rows the street proof
  // filed, and the served-district predicate — the
  // district bundle's own test, read off the directory's
  // LSOA letters — separates an England district from a
  // Scottish one. The rebuild's derivation is the
  // corrected one (migration 0033): the section also
  // files the two deploy phantoms and proves neither
  // pairing is derived.
  const placeSims = await client.query(
    `SELECT similarity('CHLEMSFORD', 'CHELMSFORD') AS hit,
            similarity('CHELMSFORD', 'CHELTENHAM') AS miss`,
  );
  const placeHit = Number(placeSims.rows[0].hit);
  const placeMiss = Number(placeSims.rows[0].miss);
  assert(
    placeHit >= 0.4,
    `the witness place misspelling clears the pinned 0.4 threshold (CHLEMSFORD ~ CHELMSFORD = ${placeHit.toFixed(4)})`,
  );
  assert(
    placeMiss < 0.4,
    `the nearest unrelated real town stays below it (CHELMSFORD ~ CHELTENHAM = ${placeMiss.toFixed(4)})`,
  );

  // The deploy follow-up witnesses (19 Nov 2026), in
  // their real filed shapes, inserted before the
  // rebuild so the assertions below run against a
  // world containing both phantoms: one deed's
  // CM92 1LX home under CHELMSFORD (the single-record
  // pairing the corroboration floor withholds) and
  // two homes under the literal postcode UNKNOWN
  // (the pairing the grammar withholds).
  await client.query(
    `INSERT INTO picking_index (postcode, paon, saon, street, town, home_key, sources, sales_edition, epc_edition)
     VALUES ('CM92 1LX', 'SANDRINGHAM HOUSE', NULL, 'SANDRINGHAM AVENUE', 'CHELMSFORD', 'SANDRINGHAM HOUSE||SANDRINGHAM AVENUE', ARRAY['sales'], 'proof', NULL),
            ('UNKNOWN', '1', NULL, 'PROOF STREET', 'WIRRAL', '1||PROOF STREET', ARRAY['sales'], 'proof', NULL),
            ('UNKNOWN', '2', NULL, 'PROOF STREET', 'WIRRAL', '2||PROOF STREET', ARRAY['sales'], 'proof', NULL)`,
  );

  await rebuildPickingPlaces(client);
  const placeRows = await client.query(
    `SELECT place_norm, place_display, outward, postcode_count
       FROM picking_places
      WHERE place_norm = 'CHELMSFORD'`,
  );
  assert(placeRows.rows.length === 1, "the place rebuild files one row per (place, district)");
  assert(
    placeRows.rows[0].outward === "CM3" &&
      placeRows.rows[0].place_display === "CHELMSFORD" &&
      placeRows.rows[0].postcode_count === 2,
    "the place row carries its district and distinct postcode count (Chelmsford in CM3: CM3 2JT + CM3 2JU)",
  );
  const phantomPlaces = await client.query(
    `SELECT place_norm, outward FROM picking_places
      WHERE outward = 'CM92' OR place_norm = 'WIRRAL'`,
  );
  assert(
    phantomPlaces.rows.length === 0,
    "no place row is filed on a single record (CM92 1LX under CHELMSFORD) or from an unparseable postcode (UNKNOWN under WIRRAL)",
  );
  const fuzzyPlace = await client.query(
    "SELECT place_norm FROM picking_places WHERE place_norm % 'CHLEMSFORD'",
  );
  assert(
    fuzzyPlace.rows.some((row) => row.place_norm === "CHELMSFORD"),
    "the % operator at the pinned limit offers the real place for the misspelling",
  );

  await client.query(
    `INSERT INTO postcode_cache (postcode, latitude, longitude, lsoa_code)
     VALUES ('CM3 9ZZ', 51.75, 0.58, 'E01021395'),
            ('EH9 9ZZ', 55.95, -3.19, 'S01014710')`,
  );
  // The served-district predicate in the read model's
  // own form (lib/server/places.ts): outward equality
  // on the postcode's first token, riding migration
  // 0017's index — the spaced-prefix LIKE it replaced
  // was unindexable by construction (a pattern built
  // from the row itself) and is not what the product
  // runs any more.
  const served = await client.query(
    `SELECT
       EXISTS (SELECT 1 FROM postcode_cache
                WHERE split_part(postcode, ' ', 1) = 'CM3'
                  AND (lsoa_code LIKE 'E%' OR lsoa_code LIKE 'W%')) AS england,
       EXISTS (SELECT 1 FROM postcode_cache
                WHERE split_part(postcode, ' ', 1) = 'EH9'
                  AND (lsoa_code LIKE 'E%' OR lsoa_code LIKE 'W%')) AS scotland`,
  );
  assert(
    served.rows[0].england === true && served.rows[0].scotland === false,
    "the served-district predicate offers an England district and withholds a Scottish one",
  );

  // M7.13 — the gift_tokens table (migration 0034): the
  // claim shell's store. The proof covers the table's
  // own guarantees — the lifecycle's CHECK, the
  // pending-token uniqueness the binding relies on, and
  // the round-trip the store performs.
  const giftColumns = await client.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'gift_tokens'`,
  );
  const giftColumnNames = new Set(giftColumns.rows.map((row) => row.column_name));
  for (const column of [
    "token",
    "buyer_email",
    "claimant_email",
    "status",
    "order_ref",
    "issued_at",
    "expires_at",
    "claimed_at",
    "redeemed_at",
    "pending_email",
    "pending_token",
    "pending_sent_at",
  ]) {
    assert(giftColumnNames.has(column), `gift_tokens carries ${column}`);
  }
  await client.query(
    `INSERT INTO gift_tokens (token, buyer_email, status, issued_at, expires_at)
     VALUES ('proof-gift-token-000000000000001', 'buyer@example.co.uk', 'issued', now(), now() + interval '30 days')`,
  );
  const giftRead = await client.query(
    `SELECT status, buyer_email FROM gift_tokens WHERE token = 'proof-gift-token-000000000000001'`,
  );
  assert(
    giftRead.rows[0].status === "issued" && giftRead.rows[0].buyer_email === "buyer@example.co.uk",
    "a gift inserts as Issued and reads back",
  );
  // Expected-failure inserts run inside savepoints, so
  // a refused statement does not abort the proof's one
  // transaction.
  let statusCheckHeld = false;
  await client.query("SAVEPOINT gift_status_check");
  try {
    await client.query(
      `INSERT INTO gift_tokens (token, buyer_email, status, issued_at, expires_at)
       VALUES ('proof-gift-token-000000000000002', 'buyer@example.co.uk', 'expired', now(), now() + interval '30 days')`,
    );
  } catch {
    statusCheckHeld = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT gift_status_check");
  assert(
    statusCheckHeld,
    "the status CHECK refuses a stored 'expired' — expiry is derived, never stored (D21)",
  );
  await client.query(
    `UPDATE gift_tokens SET pending_email = 'friend@example.co.uk', pending_token = 'proof-confirm-token-0000000001'
      WHERE token = 'proof-gift-token-000000000000001'`,
  );
  let pendingUniqueHeld = false;
  await client.query("SAVEPOINT gift_pending_unique");
  try {
    await client.query(
      `INSERT INTO gift_tokens (token, buyer_email, status, issued_at, expires_at, pending_token)
       VALUES ('proof-gift-token-000000000000003', 'buyer@example.co.uk', 'issued', now(), now() + interval '30 days', 'proof-confirm-token-0000000001')`,
    );
  } catch {
    pendingUniqueHeld = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT gift_pending_unique");
  assert(
    pendingUniqueHeld,
    "the pending-token unique index refuses one confirmation credential on two gifts",
  );

  // The journey events store (M7.14, migration 0036):
  // the tables stand, the pinned catalogue is the CHECK's
  // own list, the dedupe claim leaves exactly one row,
  // the prune predicate (scripts/prune-journey-events.mjs's
  // retention line, word for word) removes only what sits
  // past 13 months, and the alert memory counts a
  // fingerprint's sightings on one row.
  const journeyTables = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_name IN ('journey_events', 'journey_event_alerts')`,
  );
  assert(journeyTables.rows[0].n === 2, "the journey events tables exist (migration 0036)");

  await client.query(
    `INSERT INTO journey_events (event, route_pattern, dedupe_key)
     VALUES ('page_view', '/', 'proof-dedupe-key-0001')
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
  );
  await client.query(
    `INSERT INTO journey_events (event, route_pattern, dedupe_key)
     VALUES ('page_view', '/', 'proof-dedupe-key-0001')
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
  );
  const dedupeRows = await client.query(
    `SELECT count(*)::int AS n FROM journey_events WHERE dedupe_key = 'proof-dedupe-key-0001'`,
  );
  assert(
    dedupeRows.rows[0].n === 1,
    "a retried post with the same dedupe key leaves exactly one event row",
  );

  let unlistedRefused = false;
  await client.query("SAVEPOINT journey_unlisted_event");
  try {
    await client.query(
      `INSERT INTO journey_events (event) VALUES ('an_event_the_plan_never_pinned')`,
    );
  } catch {
    unlistedRefused = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT journey_unlisted_event");
  assert(unlistedRefused, "the events table refuses an event name outside the pinned catalogue");

  await client.query(
    `INSERT INTO journey_events (event, occurred_at)
     VALUES ('page_view', now() - interval '13 months' - interval '1 day'),
            ('page_view', now() - interval '13 months' + interval '1 day')`,
  );
  const pruned = await client.query(
    `DELETE FROM journey_events WHERE occurred_at < now() - interval '13 months'`,
  );
  assert(
    pruned.rowCount === 1,
    "the 13-month prune predicate removes only the event past the line",
  );
  const keptRows = await client.query(
    `SELECT count(*)::int AS n FROM journey_events
      WHERE occurred_at > now() - interval '13 months'`,
  );
  assert(keptRows.rows[0].n >= 1, "the event inside the retention line survives the prune");

  await client.query(
    `INSERT INTO journey_event_alerts (fingerprint, event, error_name, route_pattern, total_count)
     VALUES ('page_error|ProofError|/proof', 'page_error', 'ProofError', '/proof', 1)
     ON CONFLICT (fingerprint) DO UPDATE
       SET total_count = journey_event_alerts.total_count + 1, last_seen_at = now()`,
  );
  await client.query(
    `INSERT INTO journey_event_alerts (fingerprint, event, error_name, route_pattern, total_count)
     VALUES ('page_error|ProofError|/proof', 'page_error', 'ProofError', '/proof', 1)
     ON CONFLICT (fingerprint) DO UPDATE
       SET total_count = journey_event_alerts.total_count + 1, last_seen_at = now()`,
  );
  const alertRows = await client.query(
    `SELECT total_count FROM journey_event_alerts WHERE fingerprint = 'page_error|ProofError|/proof'`,
  );
  assert(
    alertRows.rows.length === 1 && Number(alertRows.rows[0].total_count) === 2,
    "the alert memory holds one row per error fingerprint and counts its sightings",
  );

  // The contact messages store (BUG-028 fix, migration
  // 0037): the table stands, a stored message reads
  // back whole (stored is what "received" means), and
  // the length CHECKs refuse what the form's own
  // validation would refuse (lib/contact.ts's caps,
  // mirrored in the migration).
  const contactTables = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_name = 'contact_messages'`,
  );
  assert(contactTables.rows[0].n === 1, "the contact messages table exists (migration 0037)");

  await client.query(
    `INSERT INTO contact_messages (name, email, message)
     VALUES ('Proof Visitor', 'proof@example.co.uk', 'A proof message from the prove script.')`,
  );
  const contactRows = await client.query(
    `SELECT name, email, message FROM contact_messages WHERE email = 'proof@example.co.uk'`,
  );
  assert(
    contactRows.rows.length === 1 && contactRows.rows[0].message.includes("proof message"),
    "a stored contact message reads back whole",
  );

  let overCapRefused = false;
  await client.query("SAVEPOINT contact_over_cap");
  try {
    await client.query(
      `INSERT INTO contact_messages (name, email, message)
       VALUES ('Proof Visitor', 'proof@example.co.uk', repeat('x', 5001))`,
    );
  } catch {
    overCapRefused = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT contact_over_cap");
  assert(overCapRefused, "the messages table refuses a message past the form's own cap");

  // The street lines table (M8.3, migration 0038): the
  // table stands with its GiST index, a filed line reads
  // back through the frame query the flood source runs,
  // and the primary key refuses a second filing of the
  // same OSM way.
  const streetTables = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.tables
      WHERE table_name = 'street_lines'`,
  );
  assert(streetTables.rows[0].n === 1, "the street lines table exists (migration 0038)");
  const streetIndexes = await client.query(
    `SELECT count(*)::int AS n FROM pg_indexes
      WHERE tablename = 'street_lines' AND indexname = 'street_lines_geom_idx'`,
  );
  assert(streetIndexes.rows[0].n === 1, "the street lines geometry index exists");
  await client.query(
    `INSERT INTO street_lines (osm_id, name, highway, geom, source_name, source_date)
     VALUES (990000001, 'Proof Street', 'residential',
             ST_GeomFromText('LINESTRING(0.603 51.776, 0.604 51.777)', 4326),
             'prove', '2026-11-12')`,
  );
  const streetRows = await client.query(
    `SELECT name FROM street_lines
     WHERE geom && ST_MakeEnvelope(0.59, 51.76, 0.62, 51.79, 4326)
       AND ST_Intersects(geom, ST_MakeEnvelope(0.59, 51.76, 0.62, 51.79, 4326))`,
  );
  assert(
    streetRows.rows.length === 1 && streetRows.rows[0].name === "Proof Street",
    "a filed street line reads back through the flood map's frame query",
  );
  let dupeRefused = false;
  await client.query("SAVEPOINT street_dupe");
  try {
    await client.query(
      `INSERT INTO street_lines (osm_id, name, highway, geom, source_name)
       VALUES (990000001, 'Proof Street Again', 'residential',
               ST_GeomFromText('LINESTRING(0.603 51.776, 0.604 51.777)', 4326), 'prove')`,
    );
  } catch {
    dupeRefused = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT street_dupe");
  assert(dupeRefused, "the street lines table refuses a second filing of the same OSM way");
  await client.query("DELETE FROM street_lines WHERE osm_id = 990000001");

  // Founder fix batch (19 Nov 2026) — the district flood
  // defences corridor query, old form against new form.
  // The district page's watercourse roll-up ran a
  // geography distance test for every defence against
  // every district postcode (8–10 s of the district
  // page's 12–14 s); the shipped query (DEFENCE_
  // WATERCOURSES_SQL in lib/district.ts, restated here in
  // the proof's own hand, as the served-district
  // predicate above is restated) first restricts
  // candidate defences by the district's expanded
  // bounding box through the GiST index, and runs the
  // distance test only for those. The expansion (0.06
  // degrees) is a strict superset of the 2-mile corridor
  // at every UK latitude, so the two forms must answer
  // identically — proven here on a corpus built to
  // separate them if the prefilter ever cut a true
  // corridor member: a defence inside the corridor, one
  // outside the box entirely, one inside the box but
  // beyond the corridor (the distance leg must still
  // exclude it), and an unnamed defence inside the
  // corridor (the name filter must still exclude it).
  await client.query(
    `INSERT INTO postcode_cache (postcode, latitude, longitude, lsoa_code)
     VALUES ('ZZ9 1AA', 51.7000, 0.4600, 'E01000001'),
            ('ZZ9 1AB', 51.7100, 0.4700, 'E01000001')`,
  );
  await client.query(
    `INSERT INTO flood_defences (asset_id, water_course_name, geom)
     VALUES
       ('PROOF-D1', 'River Chelmer',
        ST_Multi(ST_GeomFromText('LINESTRING(0.4600 51.6950, 0.4610 51.6960)', 4326))),
       ('PROOF-D2', 'Far River',
        ST_Multi(ST_GeomFromText('LINESTRING(0.6000 51.8500, 0.6010 51.8510)', 4326))),
       ('PROOF-D3', 'Edge Brook',
        ST_Multi(ST_GeomFromText('LINESTRING(0.4650 51.7450, 0.4655 51.7455)', 4326))),
       ('PROOF-D4', NULL,
        ST_Multi(ST_GeomFromText('LINESTRING(0.4605 51.7005, 0.4615 51.7015)', 4326)))`,
  );
  const proofPostcodes = ["ZZ9 1AA", "ZZ9 1AB"];
  // The pre-fix form: the distance test over every
  // district postcode, no prefilter.
  const defencesOld = await client.query(
    `SELECT DISTINCT fd.water_course_name AS name
       FROM flood_defences fd
      WHERE fd.water_course_name IS NOT NULL
        AND fd.water_course_name <> ''
        AND EXISTS (
              SELECT 1
                FROM postcode_cache pc
               WHERE pc.postcode = ANY($1)
                 AND ST_DWithin(fd.geom::geography, pc.geom::geography, 3218.688)
            )
      ORDER BY fd.water_course_name`,
    [proofPostcodes],
  );
  // The shipped form, restated: box prefilter first.
  const defencesNew = await client.query(
    `SELECT DISTINCT fd.water_course_name AS name
       FROM flood_defences fd,
            (SELECT ST_Expand(ST_Extent(geom), 0.06) AS box
               FROM postcode_cache
              WHERE postcode = ANY($1)) AS district
      WHERE fd.water_course_name IS NOT NULL
        AND fd.water_course_name <> ''
        AND fd.geom && district.box
        AND EXISTS (
              SELECT 1
                FROM postcode_cache pc
               WHERE pc.postcode = ANY($1)
                 AND ST_DWithin(fd.geom::geography, pc.geom::geography, 3218.688)
            )
      ORDER BY fd.water_course_name`,
    [proofPostcodes],
  );
  const oldNames = defencesOld.rows.map((row) => row.name);
  const newNames = defencesNew.rows.map((row) => row.name);
  assert(
    JSON.stringify(oldNames) === JSON.stringify(["River Chelmer"]),
    "the pre-fix defences form names only the corridor river (box-outside and unnamed defences excluded)",
  );
  assert(
    JSON.stringify(newNames) === JSON.stringify(oldNames),
    "the box-prefiltered defences form answers identically to the pre-fix form (in-box beyond-corridor defence still excluded by the distance leg)",
  );

  // The council-tax components CHECK (BUG-426, migration
  // 0049): the six filed components must sum to no more
  // than the area average Band D + 10p. Spelthorne's
  // published row — billing £235.50, county £1,938.42,
  // police £352.57 against an area Band D of £2,526.44,
  // 5p over — files on both the live table and the stage
  // table; a row exactly 10p over files (the bound
  // itself); a row 11p over is refused on both.
  await client.query(
    `INSERT INTO council_tax_charges
       (billing_authority_ons_code, authority_name, nation, tax_year,
        band_d_area_average_pence, parish_averaged,
        billing_authority_component_pence, county_component_pence, police_component_pence)
     VALUES ('PROOF-CT-5P', 'Proof Five Pence', 'england', '2026-27',
             252644, false, 23550, 193842, 35257),
            ('PROOF-CT-10P', 'Proof Ten Pence', 'england', '2026-27',
             252644, false, 23550, 193842, 35262)`,
  );
  const ctRows = await client.query(
    `SELECT count(*)::int AS n FROM council_tax_charges
      WHERE billing_authority_ons_code LIKE 'PROOF-CT-%'`,
  );
  assert(
    ctRows.rows[0].n === 2,
    "Spelthorne's 5p gap and the 10p boundary both file on the live table (BUG-426)",
  );
  let ct11Refused = false;
  await client.query("SAVEPOINT ct_11p_live");
  try {
    await client.query(
      `INSERT INTO council_tax_charges
         (billing_authority_ons_code, authority_name, nation, tax_year,
          band_d_area_average_pence, parish_averaged,
          billing_authority_component_pence, county_component_pence, police_component_pence)
       VALUES ('PROOF-CT-11P', 'Proof Eleven Pence', 'england', '2026-27',
               252644, false, 23550, 193842, 35263)`,
    );
  } catch {
    ct11Refused = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT ct_11p_live");
  assert(ct11Refused, "an 11p gap is still refused on the live table (BUG-426)");

  await client.query(
    `INSERT INTO council_tax_charges_stage
       (billing_authority_ons_code, authority_name, nation, tax_year,
        band_d_area_average_pence, parish_averaged,
        billing_authority_component_pence, county_component_pence, police_component_pence, seq)
     VALUES ('PROOF-CTS-5P', 'Proof Five Pence', 'england', '2026-27',
             252644, false, 23550, 193842, 35257, 9001),
            ('PROOF-CTS-10P', 'Proof Ten Pence', 'england', '2026-27',
             252644, false, 23550, 193842, 35262, 9002)`,
  );
  const ctsRows = await client.query(
    `SELECT count(*)::int AS n FROM council_tax_charges_stage
      WHERE billing_authority_ons_code LIKE 'PROOF-CTS-%'`,
  );
  assert(
    ctsRows.rows[0].n === 2,
    "Spelthorne's 5p gap and the 10p boundary both file on the stage table (BUG-426)",
  );
  let cts11Refused = false;
  await client.query("SAVEPOINT ct_11p_stage");
  try {
    await client.query(
      `INSERT INTO council_tax_charges_stage
         (billing_authority_ons_code, authority_name, nation, tax_year,
          band_d_area_average_pence, parish_averaged,
          billing_authority_component_pence, county_component_pence, police_component_pence, seq)
       VALUES ('PROOF-CTS-11P', 'Proof Eleven Pence', 'england', '2026-27',
               252644, false, 23550, 193842, 35263, 9003)`,
    );
  } catch {
    cts11Refused = true;
  }
  await client.query("ROLLBACK TO SAVEPOINT ct_11p_stage");
  assert(cts11Refused, "an 11p gap is still refused on the stage table (BUG-426)");

  await client.query("ROLLBACK");
  console.log("All proofs passed; test rows rolled back.");
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
