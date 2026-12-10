// The warm-up gate (plan step M7.3 harness; BUG-451 fix, 9 Dec 2026):
// Playwright waits for every webServer URL before running a spec, so
// this script only starts listening once the golden checks have been
// run for real against the app on :4173 and their bundle_cache rows
// are filed — the specs then measure the warm system the play server
// presents.
//
// What the old gate did wrong (CI #452, BUG-451): it hit the
// /api/check parts for three brains only (nearby/flood/area — never
// crime, never the short derivation) and it hit the results pages
// without consuming the response body, so the streamed check stalled
// on backpressure and the bundles never filed. The smoke specs then
// ran cold checks against the 60 s test timeout and 17 of 35 failed.
//
// What this gate does: for each golden postcode it fetches the
// whole-postcode page (/search/home?postcode=… — rung 2) and each
// golden home's own page (?home=<home key> — rung 1), consuming the
// full response body, so the server's five-bundle derivation runs to
// completion and files every brain (nearby, flood, crime, area,
// short). Then it reads bundle_cache directly and only opens the
// gate once every expected row is present.
//
// The cold pool is NOT warmed: cold.e2e.ts runs first checks against
// pool postcodes the seed never files, and this gate never touches
// them — a warmed pool postcode would unmake the cold specs. Two
// honest exceptions, both warned, never fatal: Beaulieu CM1 6ER's
// crime is a first-check load by design (the seed files no crime
// for it), so its crime row arrives only if the live Police.uk
// fetch lands; and Cardiff CF11 8AA's area bundle is not written
// while its EPC section is not filed. Neither is a smoke postcode,
// so neither blocks the gate.
//
// A smoke postcode that will not warm is a hard failure: the gate
// exits 1 with the missing rows named, instead of handing the suite
// 17 cold-check timeouts to diagnose. Warm-up requests retry once
// (this is harness, not product).

import { createServer } from "node:http";

import pg from "pg";

const base = "http://127.0.0.1:4173";
const BRAINS = ["nearby", "flood", "crime", "area", "short"];

// The three smoke postcodes, at both rungs the smoke suite uses:
// rung 2 is the whole-postcode check, rung 1 is the golden home's
// own check. The home keys are homeKeyOf (lib/bundle-cache.ts):
// PAON | SAON | street, upper-cased, punctuation to spaces.
const SMOKE_RUNG_2 = ["CM3 2JT", "E16 1GN", "KT17 1FH"];
const SMOKE_RUNG_1 = [
  { postcode: "CM3 2JT", home: "19||BIRKDALE RISE", label: "19 Birkdale Rise" },
  { postcode: "E16 1GN", home: "6||EXETER ROAD", label: "6 Exeter Road" },
  {
    postcode: "KT17 1FH",
    home: "MINERVA HOUSE 12|FLAT 4|CERES CRESCENT",
    label: "Flat 4, Minerva House, 12 Ceres Crescent",
  },
];

// The regression-only golden postcodes, rung 2 (the regression
// specs rode on the old gate's cover for these — journey.e2e.ts
// says so for CM1 6ER — so they stay warmed, after the smoke
// set). CM1 6ER's rung-1 home is the regression spec's pick.
const REGRESSION_RUNG_2 = ["CF11 8AA", "CM1 6ER", "CM0 7AA"];
const REGRESSION_RUNG_1 = [
  { postcode: "CM1 6ER", home: "49||GEORGE HEARD CRESCENT", label: "49 George Heard Crescent" },
];
// Not-covered page: a directory read, no bundles to file.
const NOT_COVERED = ["EH1 1AD"];

async function hit(path, label, attempts = 2) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const started = Date.now();
      const res = await fetch(base + path, { signal: AbortSignal.timeout(300_000) });
      // Consume the whole body: the results page streams until
      // the five-bundle derivation settles, so the headers alone
      // prove nothing — only a fully read body proves the check
      // ran to completion and filed.
      await res.text();
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (res.ok) {
        console.log(`warm-gate: ${label} warmed in ${seconds}s.`);
        return true;
      }
      console.log(`warm-gate: ${label} answered ${res.status} — retrying.`);
    } catch (error) {
      console.log(`warm-gate: ${label} failed (${error.message}) — retrying.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.log(`warm-gate: ${label} did not answer cleanly after ${attempts} attempts.`);
  return false;
}

for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(base + "/");
    if (res.ok) break;
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

// Smoke set first, so a failure there fails fast without
// spending minutes on the regression set.
let failed = false;
for (const pc of SMOKE_RUNG_2) {
  const q = encodeURIComponent(pc);
  if (!(await hit(`/search/home?postcode=${q}`, `rung 2 ${pc}`))) failed = true;
}
for (const h of SMOKE_RUNG_1) {
  const q = encodeURIComponent(h.postcode);
  const key = encodeURIComponent(h.home);
  if (!(await hit(`/search/home?postcode=${q}&home=${key}`, `rung 1 ${h.label}, ${h.postcode}`)))
    failed = true;
}
if (failed) {
  console.error("warm-gate: a smoke check would not warm — refusing to open the gate.");
  process.exit(1);
}
for (const pc of REGRESSION_RUNG_2) {
  const q = encodeURIComponent(pc);
  await hit(`/search/home?postcode=${q}`, `rung 2 ${pc}`);
}
for (const h of REGRESSION_RUNG_1) {
  const q = encodeURIComponent(h.postcode);
  const key = encodeURIComponent(h.home);
  await hit(`/search/home?postcode=${q}&home=${key}`, `rung 1 ${h.label}, ${h.postcode}`);
}
for (const pc of NOT_COVERED) {
  const q = encodeURIComponent(pc);
  await hit(`/search/home?postcode=${q}`, `not-covered ${pc}`);
}

// Verify the filings: every expected (postcode, brain, rung,
// home_key) row in bundle_cache. The keying
// (lib/bundle-cache.ts): nearby, flood and crime are
// postcode-level — their home_key is "" at both rungs.
// Area and short are home-level — at rung 1 they file
// under the home's own key, at rung 2 under the
// street|building narrowing ("|" for the whole-postcode
// check; rung 2 matches on any key here, the narrowing
// is not what the gate is proving). Rows that may be
// absent by design (CM1 6ER crime — a first-check load;
// CF11 8AA area — EPC not filed) only warn; a missing
// smoke row fails the gate, so a wrong home key or a
// stalled derivation is caught here, not in the suite.
const MAY_BE_ABSENT = [
  { postcode: "CM1 6ER", brain: "crime" },
  { postcode: "CF11 8AA", brain: "area" },
];
if (!process.env.DATABASE_URL) {
  console.log("warm-gate: DATABASE_URL is not set — skipping the bundle_cache verification.");
} else {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const expected = [];
    for (const pc of [...SMOKE_RUNG_2, ...REGRESSION_RUNG_2])
      for (const brain of BRAINS) expected.push({ postcode: pc, brain, rung: 2, homeKey: null });
    // Rung 1: area and short file under the home's own
    // key; nearby, flood and crime file under "" (their
    // facts are postcode-level, the same for every home
    // in the postcode).
    const HOME_KEYED = ["area", "short"];
    for (const h of [...SMOKE_RUNG_1, ...REGRESSION_RUNG_1])
      for (const brain of BRAINS)
        expected.push({
          postcode: h.postcode,
          brain,
          rung: 1,
          homeKey: HOME_KEYED.includes(brain) ? h.home : "",
        });
    const postcodes = [...new Set(expected.map((e) => e.postcode))];
    let missing = expected;
    for (let i = 0; i < 6; i++) {
      const { rows } = await pool.query(
        "SELECT postcode, brain, rung, home_key FROM bundle_cache WHERE postcode = ANY($1)",
        [postcodes],
      );
      missing = expected.filter(
        (e) =>
          !rows.some(
            (r) =>
              r.postcode === e.postcode &&
              r.brain === e.brain &&
              r.rung === e.rung &&
              (e.homeKey === null || r.home_key === e.homeKey),
          ),
      );
      if (missing.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
    const filed = expected.length - missing.length;
    console.log(`warm-gate: bundle_cache holds ${filed} of ${expected.length} expected rows.`);
    const fatal = missing.filter(
      (m) =>
        !MAY_BE_ABSENT.some((a) => a.postcode === m.postcode && a.brain === m.brain) &&
        SMOKE_RUNG_2.includes(m.postcode),
    );
    const warned = missing.filter((m) => !fatal.includes(m));
    for (const m of warned)
      console.log(
        `warm-gate: missing (warn only): ${m.brain} rung ${m.rung} ${m.postcode}${m.homeKey ? ` home ${m.homeKey}` : ""}.`,
      );
    if (fatal.length > 0) {
      for (const m of fatal)
        console.error(
          `warm-gate: MISSING: ${m.brain} rung ${m.rung} ${m.postcode}${m.homeKey ? ` home ${m.homeKey}` : ""}.`,
        );
      console.error("warm-gate: a smoke check did not file — refusing to open the gate.");
      process.exit(1);
    }
  } finally {
    await pool.end();
  }
}

console.log("warm-gate: warm-up done — opening the gate.");

createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("warm");
}).listen(4174, "127.0.0.1");
