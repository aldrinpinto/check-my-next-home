# Flood defences fixture (plan step M6.27, re-cut at the BUG-418 build, 6 Dec 2026)

A subset of the Environment Agency's AIMS Spatial Flood
Defences register (AfA345, Open Government Licence),
captured for the loader and brain tests:

- `flood-defences-1.geojson` … `flood-defences-4.geojson`
  — the subset as numbered GeoJSON parts (the rivers-and-sea
  fixture idiom: each part is a FeatureCollection in
  EPSG:27700, as the OGC service answers). 834 features:
  every published defence whose line comes within 2.5 miles
  (British National Grid plane) of one of the three golden
  homes, so the within-2-miles sets are complete — Birkdale
  26, Exeter 443, Minerva 52, the counts the loader's
  golden checks and the brain's golden tests lock. Rows are
  verbatim copies of the service's answers, sorted by
  asset_id. The asset set is identical to the 13 Nov 2026
  GeoPackage subset this replaces — no defence near a
  golden home was added, removed or moved in between.
- `fixture.json` — the capture stamp: the edition is the
  capture date (2026-12-06, the read-start-date form), the
  date the loader files as the source date in fixture mode.

The full national register (141,448 features) is never
committed; the live loader reads it from the OGC API
Features service named in the loader.

Note: the Exeter nearest defence is a tie — assets 14473
and 8140 (both Wall, River Lea or Lee) sit at exactly the
same distance (931.5015 m), so which one the statistics
name depends on read order. The locked expectation does
not name an Exeter asset id, for exactly that reason.
