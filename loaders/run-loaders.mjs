// Loader runner (plan step M4.8). One entry point that runs the
// contract canary probes and the due dataset loads, records the
// whole run in the loader_runs tables, sends ONE email per run
// (an alert on failure, a short OK heartbeat on success — so a
// missing email is itself visible), and exits non-zero on any
// failure, including the email failing.
//
//   npm run load:all                        live run (due datasets)
//   npm run load:all -- --flood-only        the quarterly flood job ONLY (see below)
//   npm run load:all -- --canary-only       probes only
//   npm run load:all -- --timers            print the schedule registry and exit
//   npm run load:all -- --file tests/fixtures --kind practice-break --env ci
//
// Design rules (M4.8 gap check, 12 Nov 2026):
//   - Canary first; a failed probe alerts but never blocks a
//     load — the loaders' own validation is the filing authority.
//   - Continue on failure: one broken source never blocks the
//     rest of the month. The one exception: with no postcode
//     directory at all, downstream loads are skipped, because
//     they have nothing to join onto.
//   - The runner is the only writer of the run record; if the
//     database is down it falls back to a JSON-lines file and
//     still sends the email from memory — alerting never depends
//     on the log being writable.
//   - "Within an hour" means what it can honestly mean: the
//     email is sent as the runner's last act, within an hour of
//     the run that detected the failure finishing.

import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { runCanaryProbes } from "./canary.mjs";
import { formatCount } from "./progress.mjs";

const GOLDEN_POSTCODES = ["CM3 2JT", "E16 1GN", "KT17 1FH"];
const ALERT_TO = process.env.ALERT_EMAIL_TO ?? "checkmynexthome@gmail.com";
const DAY = 86400000;

// The static class (plan step M5.8): a dataset that loads
// exactly once. dueDecision with a ~100-year threshold says
// "due" only when the loader has never succeeded — the
// runner's one due-ness mechanism, no new machinery. The
// dataset's canary probe watches for a republication; a
// re-file after one is a manual operator re-run (the M5.10
// council-tax seed precedent), matching the plan's cadence
// table: "Load once… Once; re-checked rarely".
export const STATIC_THRESHOLD_DAYS = 36500;

// --- the schedule registry (plan step M5.15, decision D19) ---------
//
// The one table that says when each loader runs and how long it
// may take. The live plan in main() reads its due-ness thresholds
// and timeouts from here, and --timers prints from here, so the
// print can never drift from the behaviour (the M5.15 check:
// "the timer list printed from the system matches the plan").
//
// Cadences, judged from the last SUCCESS, as before:
//   monthly   25 days — in practice files in every monthly run
//   quarterly 70 days — in practice every third monthly run,
//             the Jan/Apr/Jul/Oct rhythm (the postcode directory
//             rides this class: its 70-day threshold is unchanged)
//   static    the ~100-year threshold above — loads exactly once
//   gated     NO threshold and NO due-ness judgement: the timed
//             runner runs these only when their refresh gate
//             (see REFRESH_GATES) reports a new edition — never
//             on a clock. The gate is the freshness check the
//             canary already ran, compared against the edition
//             the live tables hold; a gate that cannot be read
//             is never a reason to run. (Dec 2026 refresh
//             audit: priority habitats, flood defences and
//             streets — each files through staging with an
//             atomic swap, and each was an operator job until
//             the audit wired it behind its gate.)
//   operator  NO threshold and NO timeout: the timed runner
//             never runs these. Noise (an hours-long national
//             pass) cannot be shown to fit a timed window, so
//             it is named an operator job: an operator runs it
//             by hand, and every timed run's record and email
//             lists it as SKIPPED with the date it last filed.
//             The canary freshness probes are the stale-data
//             guard.
//   floodJob  a flag on a quarterly entry, not a cadence: the
//             five flood layers keep the quarterly threshold,
//             but NEVER run inside the monthly timed run — a
//             ~5-hour national read cannot fit the 30-minute
//             window, and the timer killing it mid-read fails
//             the whole run for a job progressing exactly as
//             designed. They run in the separate quarterly
//             flood job (run-loaders --flood-only), which
//             judges due-ness by the same 70-day threshold and
//             resumes from checkpoints. A floodJob entry
//             carries no timed timeout. (Dec 2026 refresh
//             audit.)
//
// Timeouts: a per-loader map, 30 minutes for every timed loader
// today — no loader has a measured duration yet, so none gets
// headroom (D19: headroom only where measured). When a loader
// is killed by its timeout the item is recorded and emailed as
// "TIMED OUT after N minutes" (see formatTimeout), the run
// continues with the next loader, and the run fails. Gated
// loaders carry measured or estimated ceilings for one national
// pass (priority habitats 240 minutes — measured 2h on 8 Dec
// 2026; flood defences 240 minutes, estimated, resume-backed;
// streets 480 minutes, estimated ceiling, resume-backed);
// floodJob entries carry no timed timeout at all — the
// quarterly flood job gives each layer 720 minutes, a
// hung-process guard, not a window, because the loaders
// resume from checkpoints.
export const DEFAULT_TIMEOUT_MINUTES = 30;

export const LOADER_SCHEDULE = [
  { item: "load-postcodes", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-sold-prices", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-crime", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-crime-national", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-epc", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-schools", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-health", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-nurseries", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-planning-areas", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-green-belt", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-heritage", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-brownfield", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-organisation-bridge", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-built-up-areas", cadence: "static", timeoutMinutes: 30 },
  { item: "load-aqma", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-charging-zones", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-nature-designations", cadence: "quarterly", timeoutMinutes: 30 },
  // Priority habitats (Dec 2026 refresh audit): the timer runs
  // it only when the freshness check reports a new inventory
  // version — never on a clock. See REFRESH_GATES below.
  { item: "load-priority-habitats", cadence: "gated", timeoutMinutes: 240 },
  // The five flood layers (Dec 2026 refresh audit): quarterly
  // by edition, but NEVER inside the monthly timed run — see
  // the floodJob note above. floodJob entries carry no timed
  // timeout; the quarterly flood job times each layer at 720
  // minutes.
  { item: "load-flood-zones", cadence: "quarterly", floodJob: true },
  { item: "load-flood-rivers-sea", cadence: "quarterly", floodJob: true },
  { item: "load-flood-surface-water", cadence: "quarterly", floodJob: true },
  // Flood defences (Dec 2026 refresh audit): the timer runs
  // it only when the freshness check reports a content change
  // beyond the loader's ±10% count band — never on a clock.
  { item: "load-flood-defences", cadence: "gated", timeoutMinutes: 240 },
  { item: "load-flood-rivers-sea-climate", cadence: "quarterly", floodJob: true },
  { item: "load-flood-surface-water-climate", cadence: "quarterly", floodJob: true },
  { item: "load-transport", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-osm-places", cadence: "quarterly", timeoutMinutes: 30 },
  // Streets (Dec 2026 refresh audit): the timer runs it only
  // when the Geofabrik extract date has moved past the filed
  // edition — never on a clock. See REFRESH_GATES below.
  { item: "load-streets", cadence: "gated", timeoutMinutes: 480 },
  { item: "load-os-greenspace", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-ev-chargers", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-tribunal-building-safety", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-census", cadence: "static", timeoutMinutes: 30 },
  { item: "load-lsoa-bases", cadence: "static", timeoutMinutes: 30 },
  { item: "load-council-tax", cadence: "static", timeoutMinutes: 30 },
  { item: "load-claimant-count", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-dwp-uc", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-company-ownership", cadence: "monthly", timeoutMinutes: 30 },
  // London planning (D14, Phase 1) is the monthly class
  // too: the Datahub's 3-year window rolls, and each pass
  // re-pulls the window and upserts it wholesale. It
  // files its own tables from its own source —
  // directory-free. Regional, not national: only London
  // homes read it, behind the kill switch.
  { item: "load-planning-london", cadence: "monthly", timeoutMinutes: 30 },
  { item: "load-imd", cadence: "static", timeoutMinutes: 30 },
  { item: "load-air-quality", cadence: "static", timeoutMinutes: 30 },
  // The Pollution Inventory is an annual register (the
  // 2024 vintage published 20 Nov 2025 for the 2024
  // reporting year): "static" is the house class for an
  // editioned annual file — due once, then due again only
  // when a run fails. The canary (ea-pollution-inventory)
  // is what hears about the next vintage first.
  { item: "load-pollution-inventory", cadence: "static", timeoutMinutes: 30 },
  // School destinations publish each October with a
  // spring revision: quarterly catches both, and the
  // loader no-ops while the release edition stands
  // (plan step M6.34, decision D65).
  { item: "load-school-destinations", cadence: "quarterly", timeoutMinutes: 30 },
  { item: "load-pvgis", cadence: "static", timeoutMinutes: 30 },
  { item: "load-noise", cadence: "operator" },
  { item: "load-broadband", cadence: "static", timeoutMinutes: 30 },
  { item: "load-mobile", cadence: "static", timeoutMinutes: 30 },
  // The picking index's two passes (plan step M7.15B).
  // The sales pass is a monthly FULL re-extract of the
  // ~5.3GB Price Paid complete file: its own measured
  // exception to the 30-minute default (D19's headroom
  // rule, with the measurement named) — the file alone
  // streams for ~35 minutes at the sandbox's measured
  // ~2.6MB/s, so 180 minutes is the honest timeout, not
  // headroom for its own sake. The EPC pass reads a
  // founder-dropped bulk file of the same order of size
  // and shares the exception; it is scheduled monthly
  // but runs as an OPERATOR plan entry (the timer cannot
  // fetch a file that sits behind the register's
  // sign-in) — see its plan entry.
  { item: "load-picking-index", cadence: "monthly", timeoutMinutes: 180 },
  { item: "load-epc-index", cadence: "monthly", timeoutMinutes: 180 },
];

const SCHEDULE_BY_ITEM = new Map(LOADER_SCHEDULE.map((e) => [e.item, e]));

const CLASS_THRESHOLDS_DAYS = {
  monthly: 25,
  quarterly: 70,
  static: STATIC_THRESHOLD_DAYS,
  gated: null,
  operator: null,
};

export function scheduleFor(item) {
  const entry = SCHEDULE_BY_ITEM.get(item);
  if (!entry) throw new Error(`no schedule entry for ${item}`);
  return entry;
}

export function isOperatorJob(item) {
  return scheduleFor(item).cadence === "operator";
}

// The Dec 2026 refresh audit's gated class: the timer runs
// these only when their refresh gate reports a new edition
// (see REFRESH_GATES) — never on a clock. Their due-ness
// threshold is therefore null, like an operator job's; the
// gate decides.
export function isGatedJob(item) {
  return scheduleFor(item).cadence === "gated";
}

// The Dec 2026 refresh audit's flood-job flag: the five flood
// layers keep the quarterly threshold (the separate quarterly
// flood job judges due-ness by it) but never run inside the
// monthly timed run.
export function isFloodJob(item) {
  return scheduleFor(item).floodJob === true;
}

// The due-ness threshold the timed runner judges this loader by,
// or null for an operator or gated job (never judged, never run
// on a clock).
export function thresholdDaysFor(item) {
  return CLASS_THRESHOLDS_DAYS[scheduleFor(item).cadence];
}

// The loader's timeout in minutes, or null for an operator job
// (the timer never runs it, so nothing times it out) and for a
// floodJob entry (no timed timeout — the quarterly flood job
// times each layer at 720 minutes).
export function timeoutMinutesFor(item) {
  const entry = scheduleFor(item);
  if (entry.cadence === "operator" || entry.floodJob === true) return null;
  return entry.timeoutMinutes;
}

export function timeoutMsFor(item) {
  const minutes = timeoutMinutesFor(item);
  return minutes === null ? null : minutes * 60 * 1000;
}

// The words a timeout is recorded and emailed in (D19: the
// reason is stated, never left as raw stderr). Configured
// timeouts are whole minutes, so that is the wording that
// ships; a sub-minute timeout (the test-suite drill) is
// labelled in seconds rather than as a fraction of a minute.
export function formatTimeout(timeoutMs) {
  if (timeoutMs % 60000 === 0) {
    const minutes = timeoutMs / 60000;
    return `TIMED OUT after ${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return `TIMED OUT after ${seconds} second${seconds === 1 ? "" : "s"}`;
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// The run-record and email line for an operator job in a timed
// run: SKIPPED, what it is, and the date it last filed — the
// operator's stale-data prompt between the canary probes.
export function operatorSkipLine(item, lastSuccess) {
  void item;
  if (!lastSuccess) return "skipped — operator job, run by hand; never filed yet";
  const d = new Date(lastSuccess);
  const when = `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return `skipped — operator job, run by hand; last filed ${when}`;
}

// The run-record and email line for a flood layer in a timed
// run: SKIPPED, what it is, and the date it last filed — the
// prompt that the separate quarterly flood job is due.
export function floodJobSkipLine(item, lastSuccess) {
  void item;
  if (!lastSuccess) return "skipped — quarterly flood job, runs separately; never filed yet";
  const d = new Date(lastSuccess);
  const when = `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return `skipped — quarterly flood job, runs separately; last filed ${when}`;
}

// The --timers print: every registered loader, grouped by class,
// in the plan's own terms. Printed from LOADER_SCHEDULE — the
// same table the live plan reads — so the two cannot drift.
export function formatTimers() {
  const byClass = (cadence) => LOADER_SCHEDULE.filter((e) => e.cadence === cadence);
  const timed = (e) =>
    e.floodJob
      ? `  ${e.item} — quarterly flood job, runs separately (no timed timeout)`
      : `  ${e.item} — timeout ${e.timeoutMinutes} minutes`;
  const lines = [
    "Loader timers — Check My Next Home",
    "One run a month, on the 5th. In each run a loader files only when its class says it is due;",
    "due-ness is judged from the loader's last successful run.",
    "",
    "MONTHLY — due when the last success was 25 or more days ago, so in practice these file in every monthly run:",
    ...byClass("monthly").map(timed),
    "",
    "QUARTERLY — due when the last success was 70 or more days ago, so in practice every third monthly run (the Jan/Apr/Jul/Oct rhythm):",
    ...byClass("quarterly").map(timed),
    "",
    "STATIC — loads once, when it has never loaded; after that a re-file is a manual operator re-run when its canary reports a republication:",
    ...byClass("static").map(timed),
    "",
    "GATED — run by the timer only when their freshness check reports a new edition (see REFRESH_GATES); otherwise skipped, with the reason in the record. Timeouts are the measured or estimated ceilings for one national pass:",
    ...byClass("gated").map(timed),
    "",
    "OPERATOR JOBS — never run by the timer and never timed out; an operator runs them by hand, and every run's record and email lists them as SKIPPED with the date they last filed:",
    ...byClass("operator").map((e) => `  ${e.item} — operator job, no timeout`),
  ];
  return lines.join("\n");
}

// --- refresh gates (Dec 2026 refresh audit) -----------------------
//
// The three gated loaders run only when their freshness check
// reports a new edition. The check reuses the canary probe
// that already ran at the top of this run — no second network
// call — and compares the probe's published edition against
// the edition the live tables hold. A gate that cannot be
// read (probe failed, skipped, or silent) is never a reason
// to run: the loader is skipped and the reason is recorded,
// so a blind re-file can never happen.
//
//   load-priority-habitats: the probe reports the inventory
//     version as a date (Sept_26 → 2026-09-01); the filed
//     edition is max(source_date) over planning_layers
//     priority_habitat rows. Due when the published date is
//     NEWER than the filed one; an older published date
//     means the publisher republished backwards, and the
//     filed edition is left alone.
//   load-streets: the probe reports the newest Geofabrik
//     extract date; the filed edition is max(source_date)
//     over street_lines. Due when the newest extract is
//     NEWER than the filed one. Geofabrik republishes daily,
//     so this gate fires at most monthly runs — the national
//     pass is hours-long and resume-backed, and a kill
//     resumes next run rather than restarting.
//   load-flood-defences: the service publishes no edition
//     (BUG-418 ruling 1), so the gate is the loader's own
//     content guard — the OGC items count the probe already
//     fetched, against the filed flood_defences count, in
//     the ±10% band. Due only outside the band.

// The five flood layers, in the order the quarterly flood job
// runs them (plan order: zones, rivers and sea, surface water,
// then the two climate layers).
export const FLOOD_JOB_ITEMS = [
  "load-flood-zones",
  "load-flood-rivers-sea",
  "load-flood-surface-water",
  "load-flood-rivers-sea-climate",
  "load-flood-surface-water-climate",
];

// The quarterly flood job's per-layer timeout: 720 minutes is
// a hung-process guard, not a window — the flood loaders
// resume from checkpoints, so a kill resumes next run rather
// than restarting (the 29 Nov auto-resume rule).
export const FLOOD_JOB_TIMEOUT_MINUTES = 720;

export const REFRESH_GATES = {
  "load-priority-habitats": { probe: "priority-habitats", kind: "edition" },
  "load-streets": { probe: "geofabrik", kind: "edition" },
  "load-flood-defences": { probe: "flood-defences", kind: "count-band" },
};

// The pure gate decision: published (what the freshness check
// reported) against filed (what the live tables hold). Dates
// are ISO strings, so plain string comparison is the date
// comparison; counts are numbers. A gate that cannot be read
// never says due.
export function gateDecision(kind, published, filed) {
  if (kind === "edition") {
    if (published == null || published === "")
      return { due: false, reason: "gate unreadable — the freshness check reported no edition" };
    if (filed == null || filed === "")
      return { due: true, reason: `never filed yet; published edition ${published}` };
    if (published > filed)
      return {
        due: true,
        reason: `published edition ${published} is newer than the filed ${filed}`,
      };
    if (published < filed)
      return {
        due: false,
        reason: `published edition ${published} is older than the filed ${filed} — left alone`,
      };
    return {
      due: false,
      reason: `no new edition — published ${published} matches the filed edition`,
    };
  }
  // count-band
  if (!Number.isFinite(published) || !Number.isFinite(filed) || filed <= 0)
    return { due: false, reason: "gate unreadable — the freshness check reported no count" };
  const lo = Math.floor(filed * 0.9);
  const hi = Math.ceil(filed * 1.1);
  if (published < lo || published > hi)
    return {
      due: true,
      reason: `published count ${formatCount(published)} is outside the ±10% band ${formatCount(lo)}–${formatCount(hi)} around the filed ${formatCount(filed)}`,
    };
  return {
    due: false,
    reason: `no content change — published count ${formatCount(published)} sits inside the ±10% band around the filed ${formatCount(filed)}`,
  };
}

// The live gate: the canary probe's published edition or count
// against the filed edition or count from the live tables.
// `probes` is a Map of probe item name → canary result; `client`
// is the run-record database connection. A probe that failed,
// was skipped, or never ran makes the gate unreadable — the
// loader is skipped, never run.
export async function refreshGate(item, { probes, client }) {
  const gate = REFRESH_GATES[item];
  if (!gate) throw new Error(`no refresh gate for ${item}`);
  const probe = probes.get(gate.probe);
  if (!probe || probe.status === "failed" || probe.status === "skipped")
    return {
      due: false,
      reason: `gate unreadable — canary ${gate.probe} ${probe?.status ?? "did not run"}; left alone`,
    };
  if (gate.kind === "edition") {
    const filed = await filedEdition(item, client);
    return gateDecision("edition", probe.edition ?? null, filed);
  }
  const filedCount = await filedCount(item, client);
  return gateDecision("count-band", probe.count ?? null, filedCount);
}

async function filedEdition(item, client) {
  if (item === "load-priority-habitats") {
    const res = await client.query(
      "SELECT max(source_date)::text AS filed FROM planning_layers WHERE constraint_type = 'priority_habitat'",
    );
    return res.rows[0].filed;
  }
  if (item === "load-streets") {
    const res = await client.query("SELECT max(source_date)::text AS filed FROM street_lines");
    return res.rows[0].filed;
  }
  throw new Error(`no filed-edition query for ${item}`);
}

async function filedCount(item, client) {
  if (item === "load-flood-defences") {
    const res = await client.query("SELECT count(*)::int AS filed FROM flood_defences");
    return res.rows[0].filed;
  }
  throw new Error(`no filed-count query for ${item}`);
}

// --- pure core (unit-tested) --------------------------------------

export function dueDecision(lastSuccessIso, thresholdDays, now = new Date()) {
  if (!lastSuccessIso) return { due: true, reason: "never loaded successfully" };
  const age = (now.getTime() - new Date(lastSuccessIso).getTime()) / DAY;
  return age >= thresholdDays
    ? { due: true, reason: `last success ${Math.floor(age)} days ago` }
    : { due: false, reason: `not due — last success ${Math.floor(age)} days ago` };
}

// The one line of a failed loader's captured output that the
// summaries, the console and the alert email show. A child
// loader's stderr OPENS with Node's own runtime warnings on
// Node 22 — "(node:…) ExperimentalWarning: SQLite is an
// experimental feature…" from every loader that imports
// node:sqlite — so the first line is the warning, not the
// failure: it hid the greenspace loader's real error in CI
// runs 98 and 99 behind a sqlite warning. Prefer the loader's
// own "FAILED:" line (every loader's main prints one, carrying
// its error); fall back to the last line that is not Node
// runtime noise.
export function errorHeadline(errorMessage) {
  const lines = (errorMessage ?? "unknown error")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  if (lines.length === 0) return "unknown error";
  const own = lines.filter((l) => !l.startsWith("(node:") && !l.startsWith("(Use `node "));
  const pool = own.length > 0 ? own : lines;
  // A timeout label (M5.15) is the runner's own authoritative
  // reason and outranks anything the killed loader managed to
  // print before it died.
  const timedOut = pool.find((l) => l.startsWith("TIMED OUT"));
  if (timedOut) return timedOut;
  return pool.find((l) => l.includes("FAILED:")) ?? pool[pool.length - 1];
}

export function summariseRun(kind, items) {
  const failed = items.filter((i) => i.status === "failed");
  const counted = items.filter((i) => i.status !== "warning");
  const status = failed.length > 0 ? "failed" : "succeeded";
  const label = kind === "canary" ? "Canary" : "Loader run";
  const subject =
    status === "failed"
      ? `[Check My Next Home] ${label} FAILED — ${failed.map((i) => i.item).join(", ")} (${formatCount(failed.length)} of ${formatCount(counted.length)})`
      : `[Check My Next Home] ${label === "Canary" ? "Canary" : "Loaders"} OK`;
  const lines = items.map((i) => {
    if (i.status === "succeeded") return `OK      ${i.item} — ${i.logLine ?? ""}`;
    if (i.status === "skipped") return `SKIPPED ${i.item} — ${i.logLine ?? ""}`;
    if (i.status === "warning") return `WARNING ${i.item} — ${i.logLine ?? ""}`;
    return `FAILED  ${i.item} — ${errorHeadline(i.errorMessage)}`;
  });
  if (status === "failed") {
    lines.push("", "Each failed loader filed nothing; the previous data is still serving.");
  }
  return { status, subject, lines };
}

export function decideExitCode({ items, alertStatus, noEmail }) {
  if (items.some((i) => i.status === "failed")) return 1;
  if (!noEmail && alertStatus !== "sent") return 1;
  return 0;
}

// --- the email a person reads --------------------------------------
//
// The run record keeps the loaders' verbatim log lines; the email
// does not lead with them. It opens with what happened and what
// (if anything) the operator needs to do, in plain words, then
// lists each collector as one human sentence, and only then the
// technical detail. The gap check's test for this email: one
// person, no dashboard habit, thirty seconds — what broke, what
// is still serving, what do I have to do?

export const FRIENDLY_NAMES = {
  "load-postcodes": "Postcode directory",
  "load-sold-prices": "Sold prices",
  "load-crime": "Crime",
  "load-crime-national": "Crime — England totals for the per-head comparison",
  "load-epc": "Energy certificates (EPC)",
  "load-schools": "Schools",
  "load-school-destinations": "School destinations — DfE leavers' destinations",
  "load-health": "Health — GPs, pharmacies, dentists, hospitals",
  "load-nurseries": "Nurseries — Ofsted childcare register, group settings only",
  "load-planning-areas": "Planning areas — conservation areas and Article 4",
  "load-green-belt": "Green belt",
  "load-heritage": "Heritage — listed buildings and monuments",
  "load-brownfield": "Brownfield land — recorded sites and the councils that supply them",
  "load-organisation-bridge":
    "Organisation bridge — directory council names to platform entities (the supplier-gate bridge)",
  "load-built-up-areas": "Built-up areas — the ONS December 2024 boundaries",
  "load-aqma": "Air Quality Management Areas — Defra UK-AIR's declared areas",
  "load-charging-zones":
    "Charging zones — Clean Air Zones, the London ULEZ and the Scottish Low Emission Zones",
  "load-nature-designations": "Nature designations — SSSI, SAC, SPA, Ramsar, ancient woodland",
  "load-priority-habitats": "Priority habitats",
  "load-flood-zones": "Flood zones — the planning map, defences ignored",
  "load-flood-rivers-sea": "Flood likelihood — rivers and sea, defences counted",
  "load-flood-surface-water": "Flood likelihood — surface water",
  "load-flood-defences": "Flood defences — the EA's recorded defences (AIMS)",
  "load-flood-rivers-sea-climate": "Flood climate outlook — rivers and sea, one published scenario",
  "load-flood-surface-water-climate":
    "Flood climate outlook — surface water, one published scenario",
  "load-transport": "Transport — bus stops and stations",
  "load-osm-places": "Nearby places — vets, shops, eating places, parks and more",
  "load-streets": "Street lines — the streets the flood maps are drawn over",
  "load-os-greenspace": "Parks — official green spaces",
  "load-ev-chargers": "EV chargers — public charging points",
  "load-census": "Census 2021 — the area in numbers",
  "load-lsoa-bases": "Area sizes — Census residents and households by small area",
  "load-claimant-count": "Benefits figures — Claimant Count",
  "load-dwp-uc": "Benefits figures — Universal Credit",
  "load-imd": "Deprivation — Indices of Deprivation 2025",
  "load-air-quality": "Air quality — Defra modelled background",
  "load-pollution-inventory": "Industrial sites — Environment Agency Pollution Inventory",
  "load-pvgis": "Solar — PVGIS modelled yield for the location",
  "load-noise": "Noise — Defra modelled road, rail and airport",
  "load-broadband": "Broadband — Ofcom coverage by postcode",
  "load-mobile": "Mobile — Ofcom coverage by local authority",
  "load-council-tax": "Council tax — the councils' average Band D charges",
  "load-tribunal-building-safety":
    "Building safety orders — published tribunal decisions in the BSA/BSB case series",
  "load-company-ownership":
    "Company ownership — Land Registry company-owned titles, Companies House snapshots",
  "load-planning-london":
    "Planning applications — London Datahub, 3-year window within 500 m of London homes",
  "load-picking-index": "Picking index — Land Registry address parts",
  "load-epc-index": "Picking index — EPC certificate addresses",
  onspd: "Postcode directory source (canary)",
  ppd: "Sold prices source (canary)",
  police: "Crime source (canary)",
  epc: "EPC source (canary)",
  "epc-deltas": "EPC changes feed (canary)",
  gias: "Schools register (canary)",
  ofsted: "Ofsted source (canary)",
  ods: "NHS lists source (canary)",
  "cqc-directory": "CQC directory (canary)",
  "cqc-ratings": "CQC ratings (canary)",
  "conservation-area": "Conservation areas source (canary)",
  "article-4-direction-area": "Article 4 areas source (canary)",
  "green-belt": "Green belt source (canary)",
  "built-up-areas": "Built-up areas source (canary)",
  "listed-building": "Listed buildings source (canary)",
  "scheduled-monument": "Scheduled monuments source (canary)",
  sssi: "SSSI source (canary)",
  sac: "SAC source (canary)",
  spa: "SPA source (canary)",
  ramsar: "Ramsar source (canary)",
  "ancient-woodland": "Ancient woodland source (canary)",
  "ancient-woodland-revised": "Ancient woodland, revised (canary)",
  "priority-habitats": "Priority habitats source (canary)",
  "flood-zones": "Flood zones source (canary)",
  "flood-rivers-sea": "Rivers & sea flood source (canary)",
  "flood-surface-water": "Surface water flood source (canary)",
  "flood-rivers-sea-climate": "Rivers & sea flood source — climate scenario (canary)",
  "flood-surface-water-climate": "Surface water flood source — climate scenario (canary)",
  naptan: "Transport stops source (canary)",
  geofabrik: "Places map source (canary)",
  "os-greenspace": "Parks source (canary)",
  "open-charge-map": "EV chargers source (canary)",
  "nomis-census": "Census source (canary)",
  "nomis-claimant": "Claimant Count source (canary)",
  "stat-xplore-uc": "Universal Credit source (canary)",
  "govuk-iod": "Deprivation source (canary)",
  "defra-pcm": "Air quality source (canary)",
  aqma: "Air Quality Management Areas source (canary)",
  "govuk-caz": "Clean Air Zone register — GOV.UK's published list (canary)",
  "scotland-lez": "Low Emission Zone register — Scotland's published count (canary)",
  "ea-pollution-inventory": "Industrial sites source (canary)",
  "ees-destinations": "School destinations source (canary)",
  "defra-noise": "Noise source (canary)",
  "ofcom-broadband": "Broadband source (canary)",
  "ofcom-mobile": "Mobile source (canary)",
  "mhclg-council-tax": "Council tax source (canary)",
  "bsr-register": "Building Safety Register (canary)",
  postio: "Postio address backstop (canary)",
  "picking-index": "Picking index freshness (canary)",
};

function shortDetail(item) {
  const line = item.logLine ?? "";
  const pick = (re) => line.match(re)?.[1]?.trim();
  switch (item.item) {
    case "load-postcodes": {
      const edition = pick(/edition ([^·(]+)/);
      return edition ? `edition ${edition}` : "updated";
    }
    case "load-crime": {
      const window = pick(/window ([^·]+)/);
      return window ? `data window ${window.replace("..", " to ")}` : "updated";
    }
    case "load-crime-national": {
      const total = pick(/England 12-month total ([\d,]+)/);
      return total ? `England 12-month total ${total}` : "updated";
    }
    case "load-schools": {
      const gias = pick(/GIAS (\d{4}-\d{2}-\d{2})/);
      return gias ? `register dated ${gias}` : "updated";
    }
    case "load-sold-prices": {
      const edition = pick(/edition (\d{4})-(\d{2})-(\d{2})/);
      if (!edition) return "updated";
      const months = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
      ];
      const parts = line.match(/edition (\d{4})-(\d{2})-(\d{2})/);
      return `sales file dated ${Number(parts[3])} ${months[Number(parts[2]) - 1]} ${parts[1]}`;
    }
    case "load-epc": {
      const counts = [...line.matchAll(/(\d+) certificates/g)].map((m) => Number(m[1]));
      return counts.length
        ? `${counts.reduce((a, b) => a + b, 0)} certificates checked`
        : "updated";
    }
    case "load-picking-index": {
      const homes = pick(/([\d,]+) distinct homes/);
      return homes ? `${homes} homes in the picking index` : "updated";
    }
    case "load-epc-index": {
      const homes = pick(/([\d,]+) distinct homes/);
      return homes ? `${homes} homes in the picking index` : "updated";
    }
    case "load-health": {
      const ods = pick(/ODS (\d{4}-\d{2}-\d{2})/);
      return ods ? `lists dated ${ods}` : "updated";
    }
    case "load-nurseries": {
      const filed = pick(/(\d+) group settings filed/);
      return filed ? `${filed} nurseries filed` : "updated";
    }
    case "load-planning-areas": {
      const areas = pick(/conservation areas: (\d+) filed/);
      return areas ? `${areas} conservation areas filed` : "updated";
    }
    case "load-green-belt": {
      const pieces = pick(/(\d+) pieces filed/);
      return pieces ? `${pieces} green belt pieces` : "updated";
    }
    case "load-heritage": {
      const buildings = pick(/listed buildings: (\d+) filed/);
      return buildings ? `${buildings} listed buildings` : "updated";
    }
    case "load-nature-designations": {
      const sssi = pick(/SSSI: (\d+) features filed/);
      return sssi ? `${sssi} SSSIs filed` : "updated";
    }
    case "load-priority-habitats": {
      const patches = pick(/(\d+) patches filed/);
      return patches ? `${patches} habitat patches` : "updated";
    }
    case "load-flood-zones": {
      const filed = pick(/(\d+) features filed/);
      return filed ? `${filed} flood zone shapes filed` : "updated";
    }
    case "load-flood-rivers-sea": {
      const filed = pick(/(\d+) features filed/);
      return filed ? `${filed} rivers & sea shapes filed` : "updated";
    }
    case "load-flood-surface-water": {
      const filed = pick(/(\d+) features filed/);
      return filed ? `${filed} surface water shapes filed` : "updated";
    }
    case "load-flood-defences": {
      const filed = pick(/(\d+) features filed/);
      return filed ? `${filed} flood defences filed` : "updated";
    }
    case "load-flood-rivers-sea-climate": {
      const filed = pick(/(\d+) features filed/);
      return filed ? `${filed} rivers & sea climate shapes filed` : "updated";
    }
    case "load-flood-surface-water-climate": {
      const filed = pick(/(\d+) features filed/);
      return filed ? `${filed} surface water climate shapes filed` : "updated";
    }
    case "load-transport": {
      const filed = pick(/(\d+) transport stops filed/);
      return filed ? `${filed} transport stops filed` : "updated";
    }
    case "load-osm-places": {
      const filed = pick(/(\d+) places filed/);
      return filed ? `${filed} places filed` : "updated";
    }
    case "load-streets": {
      const filed = pick(/(\d+) street lines filed/);
      return filed ? `${filed} street lines filed` : "updated";
    }
    case "load-os-greenspace": {
      const filed = pick(/(\d+) points filed/);
      if (filed) return `${filed} park points filed`;
      const unchanged = pick(/edition (\S+) is unchanged/);
      return unchanged ? `edition ${unchanged} unchanged` : "updated";
    }
    case "load-ev-chargers": {
      const filed = pick(/(\d+) charging sites filed/);
      return filed ? `${filed} charging sites filed` : "updated";
    }
    case "load-census": {
      const filed = pick(/(\d+) areas filed/);
      return filed ? `${filed} areas filed` : "updated";
    }
    case "load-lsoa-bases": {
      const filed = pick(/(\d+) areas filed/);
      return filed ? `${filed} small areas sized` : "updated";
    }
    case "load-claimant-count": {
      const filed = pick(/(\d+) area-months filed/);
      return filed ? `${filed} area-months filed` : "updated";
    }
    case "load-dwp-uc": {
      const filed = pick(/uc_people: (\d+) areas/);
      return filed ? `${filed} areas filed for people on Universal Credit` : "updated";
    }
    case "load-council-tax": {
      const filed = pick(/(\d+) authorities filed/);
      return filed ? `${filed} councils' charges filed` : "updated";
    }
    case "load-tribunal-building-safety": {
      const filed = pick(/(\d+) cases filed/);
      const failures = pick(/parse failures: (\d+)/);
      if (!filed) return "updated";
      return failures && Number(failures) > 0
        ? `${filed} building-safety cases filed · ${failures} published documents could not be read (named in the run record)`
        : `${filed} building-safety cases filed`;
    }
    case "load-pvgis": {
      const filed = pick(/([\d,]+) cells filed/);
      return filed ? `${filed} solar cells filed` : "updated";
    }
    case "load-company-ownership": {
      const filed = pick(/(\d+) company-owned titles filed/);
      return filed ? `${filed} company-owned titles filed` : "updated";
    }
    case "load-planning-london": {
      const filed = pick(/([\d,]+) applications filed/);
      const proposals = pick(/([\d,]+) proposals/);
      return filed && proposals
        ? `${filed} planning applications filed (${proposals} proposals)`
        : "updated";
    }
    case "load-charging-zones": {
      const filed = pick(/(\d+) schemes filed/);
      return filed ? `${filed} charging-zone schemes filed` : "updated";
    }
    case "load-pollution-inventory": {
      const filed = pick(/([\d,]+) sites filed/);
      return filed ? `${filed} industrial sites filed` : "updated";
    }
    case "load-school-destinations": {
      if (line.includes("edition unchanged")) return "already on the current release";
      const ks4 = pick(/KS4 ([\d,]+) institutions/);
      const ks5 = pick(/KS5 ([\d,]+) institutions/);
      return ks4 && ks5 ? `${ks4} key stage 4 and ${ks5} 16-19 destination rows filed` : "updated";
    }
    default:
      return "updated";
  }
}

export function humanLine(item) {
  const name = FRIENDLY_NAMES[item.item] ?? item.item;
  if (item.status === "succeeded")
    return { icon: "OK", text: `${name} — updated fine (${shortDetail(item)}).` };
  if (item.status === "skipped")
    return {
      icon: "SKIP",
      text: `${name} — skipped: ${(item.logLine ?? "").replace(/^skipped — /, "")}`,
    };
  if (item.status === "warning")
    return { icon: "WARN", text: `${name} — noted, not alerting: ${item.logLine ?? ""}` };
  const reason = errorHeadline(item.errorMessage).slice(0, 160);
  if (item.mode === "probe") {
    return {
      icon: "FAIL",
      text: `${name} — early warning: this source changed shape or went stale, so the next real load may fail. Reason: ${reason}`,
    };
  }
  return {
    icon: "FAIL",
    text: `${name} — FAILED. Nothing was filed, so the site keeps showing the previous figures. Reason: ${reason}`,
  };
}

export function buildEmailBodies(run, items, recordNote) {
  const loads = items.filter((i) => i.mode !== "probe");
  const failed = items.filter((i) => i.status === "failed");
  const failedLoads = failed.filter((i) => i.mode !== "probe");
  const skipped = items.filter((i) => i.status === "skipped");
  const human = items.map(humanLine);

  let happened;
  if (failedLoads.length > 0) {
    happened = `${failedLoads.length} of ${loads.length} fact collectors failed (${failedLoads.map((i) => FRIENDLY_NAMES[i.item] ?? i.item).join(", ")}). The rest updated normally.`;
  } else if (failed.length > 0) {
    happened = `All ${loads.length} fact collectors updated normally, but ${failed.length} early-warning check(s) failed.`;
  } else {
    happened = `All ${loads.length} fact collectors updated normally${skipped.length > 0 ? ` (${skipped.length} not due and skipped)` : ""}.`;
  }

  let needsYou;
  if (failedLoads.length > 0) {
    needsYou =
      "Nothing urgent — the site is serving the last good figures for anything that failed. When convenient, raise it in the Property Checker implementation chat; the full failure record is in the loader_runs tables (reference below).";
  } else if (failed.length > 0) {
    needsYou =
      "Nothing is broken yet. A source has changed shape or gone stale, which may break the next monthly load — worth raising in the Property Checker implementation chat.";
  } else {
    needsYou = "Nothing. This is the regular confirmation that the facts refreshed.";
  }

  const reference = `Reference: run ${run.id} · ${run.kind} · ${run.environment} · started ${run.startedAt.toISOString()} · ${recordNote ?? "full record in the loader_runs tables."}`;
  const detailLines = items.map(
    (i) =>
      `${i.status.toUpperCase().padEnd(9)} ${i.item} — ${i.logLine ?? (i.errorMessage ? errorHeadline(i.errorMessage) : "")}`,
  );

  const text = [
    "WHAT HAPPENED",
    happened,
    "",
    "WHAT YOU NEED TO DO",
    needsYou,
    "",
    "COLLECTOR BY COLLECTOR",
    ...human.map((h) => `${h.icon.padEnd(4)} ${h.text}`),
    "",
    "TECHNICAL DETAIL (the collectors' own log lines)",
    ...detailLines,
    "",
    reference,
  ].join("\n");

  const esc = (t) => t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const colour = { OK: "#1a7f37", SKIP: "#6e7781", WARN: "#bf8700", FAIL: "#cf222e" };
  const rows = human
    .map(
      (h) =>
        `<tr><td style="padding:6px 10px 6px 0;font-weight:bold;color:${colour[h.icon]}">${h.icon}</td><td style="padding:6px 0">${esc(h.text)}</td></tr>`,
    )
    .join("");
  const html = `<div style="font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;max-width:640px;margin:0 auto;color:#1f2328;line-height:1.5">
<h2 style="font-size:18px;margin:0 0 4px">What happened</h2>
<p style="margin:0 0 16px">${esc(happened)}</p>
<h2 style="font-size:18px;margin:0 0 4px">What you need to do</h2>
<p style="margin:0 0 16px">${esc(needsYou)}</p>
<h2 style="font-size:18px;margin:0 0 4px">Collector by collector</h2>
<table style="border-collapse:collapse;margin:0 0 16px">${rows}</table>
<h2 style="font-size:15px;margin:0 0 4px;color:#57606a">Technical detail</h2>
<pre style="white-space:pre-wrap;font-size:12px;color:#57606a;background:#f6f8fa;padding:12px;border-radius:6px">${esc(detailLines.join("\n"))}</pre>
<p style="font-size:12px;color:#6e7781">${esc(reference)}</p>
</div>`;
  return { text, html };
}

// --- email ----------------------------------------------------------

async function sendRunEmail(subject, text, html) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { status: "failed", error: "RESEND_API_KEY is not set" };
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          // EM-12 (founder ruling 23 Nov 2026): never
          // Resend's sandbox sender — the placed
          // internal identity (CONTACT_NOTIFICATION_FROM)
          // where the run's environment places it, else
          // the site's one fixed proper sender, the
          // delivery mailer's own default.
          from:
            process.env.CONTACT_NOTIFICATION_FROM ??
            "Check My Next Home <reports@checkmynexthome.co.uk>",
          to: [ALERT_TO],
          subject,
          text,
          html,
        }),
      });
      if (!response.ok)
        throw new Error(`Resend HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
      return { status: "sent", error: null };
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 5000));
    }
  }
  return { status: "failed", error: lastError?.message ?? "unknown send error" };
}

// --- loader execution -------------------------------------------------

export function runLoader(name, args, timeoutMs = DEFAULT_TIMEOUT_MINUTES * 60 * 1000) {
  return new Promise((resolve) => {
    const startedAt = new Date();
    execFile(
      process.execPath,
      [join(process.cwd(), "loaders", `${name}.mjs`), ...args],
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      (error, stdout, stderr) => {
        const finishedAt = new Date();
        const outLines = (stdout ?? "").split("\n").filter((l) => l.trim() !== "");
        const logLine =
          [...outLines].reverse().find((l) => l.startsWith("load-")) ?? outLines.at(-1) ?? null;
        // execFile kills a child that overruns its timeout and
        // reports it with killed set — that kill is the one
        // failure whose reason the loader cannot state itself,
        // so the runner states it, in the label's own words,
        // ahead of whatever output survived (D19).
        const timedOut = Boolean(error && error.killed);
        const rawError = error ? stderr || error.message : null;
        const errorMessage = !error
          ? null
          : timedOut
            ? `${formatTimeout(timeoutMs)}\n${rawError.slice(-3000)}`
            : rawError.slice(-4000);
        resolve({
          item: name,
          mode: args.includes("--file") ? "fixture" : "live",
          status: error ? "failed" : "succeeded",
          startedAt,
          finishedAt,
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          logLine: error ? null : logLine,
          errorMessage,
          exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        });
      },
    );
  });
}

// --- run record -------------------------------------------------------

async function openRecord(run) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query(
    `INSERT INTO loader_runs (id, kind, environment, trigger_source, status, started_at)
     VALUES ($1,$2,$3,$4,'running',$5)`,
    [run.id, run.kind, run.environment, run.trigger, run.startedAt],
  );
  return client;
}

async function recordItems(client, runId, items) {
  for (const i of items) {
    await client.query(
      `INSERT INTO loader_run_items (run_id, item, mode, status, started_at, finished_at, duration_ms, source_name, source_date, log_line, error_message, exit_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        runId,
        i.item,
        i.mode,
        i.status,
        i.startedAt ?? null,
        i.finishedAt ?? null,
        i.durationMs ?? null,
        i.sourceName ?? null,
        i.sourceDate ?? null,
        i.logLine ?? null,
        i.errorMessage ?? null,
        i.exitCode ?? null,
      ],
    );
  }
}

async function closeRecord(client, run, items, alert) {
  const { status, subject } = summariseRun(run.kind, items);
  await client.query(
    `UPDATE loader_runs SET status = $2, finished_at = $3, alert_status = $4, alert_sent_at = $5, alert_error = $6, summary = $7 WHERE id = $1`,
    [
      run.id,
      status,
      new Date(),
      alert.status,
      alert.status === "sent" ? new Date() : null,
      alert.error ?? null,
      subject,
    ],
  );
}

// --- main ---------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const canaryOnly = args.includes("--canary-only");
  const floodOnly = args.includes("--flood-only");
  const noEmail = args.includes("--no-email");
  const noCanary = args.includes("--no-canary");
  const fileAt = args.indexOf("--file");
  const fixtureRoot = fileAt !== -1 ? args[fileAt + 1] : null;
  const kindAt = args.indexOf("--kind");
  const run = {
    id: randomUUID(),
    kind: canaryOnly ? "canary" : kindAt !== -1 ? args[kindAt + 1] : floodOnly ? "flood" : "load",
    environment: process.env.RUNNER_ENV ?? (fixtureRoot ? "local" : "local"),
    trigger: process.env.RUNNER_TRIGGER ?? "manual",
    startedAt: new Date(),
  };
  const items = [];

  // --timers prints the schedule registry and exits: no probes,
  // no loads, no record, no email (plan step M5.15).
  if (args.includes("--timers")) {
    console.log(formatTimers());
    return;
  }

  if (!noCanary || canaryOnly) {
    const probes = await runCanaryProbes();
    items.push(...probes);
    for (const p of probes) console.log(p.logLine ?? `canary ${p.item} FAILED — ${p.errorMessage}`);
  }

  let client = null;
  let recordNote = null;
  try {
    client = await openRecord(run);
  } catch (error) {
    recordNote = `run record fell back to file (${error.message})`;
  }

  // The run record's last-success reader, shared by the live
  // plan and the quarterly flood job: the last time this loader
  // completed a run that the record says succeeded.
  const lastSuccess = async (item) => {
    if (!client) throw new Error("a live run needs the run-record database (DATABASE_URL)");
    const res = await client.query(
      `SELECT max(finished_at) AS last FROM loader_run_items WHERE item = $1 AND status = 'succeeded'`,
      [item],
    );
    return res.rows[0].last;
  };

  if (!canaryOnly) {
    if (fixtureRoot) {
      // The retain opt-out (BUG-487, 13 Dec 2026): CI loads
      // sold prices twice in one job — the M4.2 fixture step,
      // then this runner pass — and the second load would trip
      // on the first load's landed retained copy. The fixture
      // database is throwaway, so retention is skipped for the
      // whole fixture pass by design; the flag rides in the
      // environment the spawned loaders inherit (runLoader
      // sets no env of its own). Real loads never set it, so
      // the hold still blocks a real next load until a person
      // clears it.
      process.env.CMNH_NO_RETAIN = "1";
      const fx = (name) => join(fixtureRoot, name);
      const runAndLog = async (name, loaderArgs) => {
        const outcome = await runLoader(name, loaderArgs);
        console.log(
          outcome.logLine ?? `${outcome.item} FAILED — ${errorHeadline(outcome.errorMessage)}`,
        );
        items.push(outcome);
      };
      await runAndLog("load-postcodes", ["--file", fx("onspd")]);
      await runAndLog("load-sold-prices", ["--file", fx("land-registry"), ...GOLDEN_POSTCODES]);
      // The crime fixture was captured for the two original
      // golden postcodes, so its fixture run takes those two;
      // sold prices tolerates all three. The EPC fixture also
      // covers KT17 1FH (captured at M6.14), but the practice
      // directory excerpt holds CM and E areas only — there is
      // no KT17 row for the loader to file against — so its
      // fixture run takes the original two as well.
      await runAndLog("load-crime", ["--file", fx("police-uk"), "CM3 2JT", "E16 1GN"]);
      await runAndLog("load-epc", ["--file", fx("epc"), "CM3 2JT", "E16 1GN"]);
      await runAndLog("load-schools", ["--file", fx("schools")]);
      await runAndLog("load-health", ["--file", fx("health")]);
      await runAndLog("load-nurseries", ["--file", fx("nurseries")]);
      await runAndLog("load-planning-areas", ["--file", fx("planning-areas")]);
      await runAndLog("load-green-belt", ["--file", fx("green-belt")]);
      await runAndLog("load-heritage", ["--file", fx("heritage")]);
      await runAndLog("load-brownfield", ["--file", fx("brownfield")]);
      await runAndLog("load-organisation-bridge", ["--file", fx("organisation-bridge")]);
      await runAndLog("load-built-up-areas", ["--file", fx("built-up-areas")]);
      await runAndLog("load-aqma", ["--file", fx("aqma")]);
      await runAndLog("load-charging-zones", ["--file", fx("charging-zones")]);
      await runAndLog("load-nature-designations", ["--file", fx("nature-designations")]);
      await runAndLog("load-priority-habitats", ["--file", fx("priority-habitats")]);
      await runAndLog("load-flood-zones", ["--file", fx("flood-zones")]);
      await runAndLog("load-flood-rivers-sea", ["--file", fx("flood-rivers-sea")]);
      await runAndLog("load-flood-surface-water", ["--file", fx("flood-surface-water")]);
      await runAndLog("load-flood-defences", ["--file", fx("flood-defences")]);
      await runAndLog("load-flood-rivers-sea-climate", ["--file", fx("flood-rivers-sea-climate")]);
      await runAndLog("load-flood-surface-water-climate", [
        "--file",
        fx("flood-surface-water-climate"),
      ]);
      await runAndLog("load-transport", ["--file", fx("transport")]);
      await runAndLog("load-osm-places", ["--file", fx("osm-places")]);
      await runAndLog("load-streets", ["--file", fx("streets")]);
      await runAndLog("load-os-greenspace", ["--file", fx("os-greenspace")]);
      await runAndLog("load-ev-chargers", ["--file", fx("ev-chargers")]);
      await runAndLog("load-census", ["--file", fx("census")]);
      await runAndLog("load-lsoa-bases", ["--file", fx("lsoa-bases")]);
      // The England crime totals (M6.20) run AFTER the LSOA
      // bases in the fixture pass, deliberately: the national
      // loader embeds the window figure into the crime
      // artefacts the earlier crime run filed, and the
      // embedding needs the bases filed for its denominator.
      // Embedded in this first pass, the figure is part of
      // the practice snapshot — and the loader's
      // embed-only-on-change rule keeps a later pass from
      // moving the artefacts again (the break-crime proof
      // diffs the crime answers across its scenario run).
      await runAndLog("load-crime-national", ["--file", fx("police-uk-national")]);
      await runAndLog("load-claimant-count", ["--file", fx("claimant-count")]);
      await runAndLog("load-dwp-uc", ["--file", fx("dwp-uc")]);
      await runAndLog("load-imd", ["--file", fx("imd")]);
      await runAndLog("load-air-quality", ["--file", fx("air")]);
      await runAndLog("load-pollution-inventory", ["--file", fx("pollution-inventory")]);
      await runAndLog("load-school-destinations", ["--file", fx("school-destinations")]);
      await runAndLog("load-pvgis", ["--file", fx("pvgis")]);
      await runAndLog("load-noise", ["--file", fx("noise")]);
      await runAndLog("load-broadband", ["--file", fx("broadband")]);
      await runAndLog("load-mobile", ["--file", fx("mobile")]);
      await runAndLog("load-council-tax", ["--file", fx("council-tax")]);
      await runAndLog("load-tribunal-building-safety", ["--file", fx("tribunal-building-safety")]);
      await runAndLog("load-company-ownership", ["--file", fx("company-ownership")]);
      await runAndLog("load-planning-london", ["--file", fx("planning-london")]);
      await runAndLog("load-picking-index", ["--file", fx("picking-index")]);
      await runAndLog("load-epc-index", ["--file", fx("epc-index")]);
    } else if (floodOnly) {
      // The quarterly flood job (Dec 2026 refresh audit): the
      // five flood layers, each judged due by the quarterly
      // 70-day threshold from its own last success, run in
      // plan order with a 720-minute timeout each — the
      // loaders resume from checkpoints, so the timeout is a
      // hung-process guard, not a window. A layer that is
      // not due is recorded SKIPPED. Nothing else runs.
      // Run it from the quarterly schedule (~8 Feb / May /
      // Aug / Nov, 03:00): npm run load:all -- --flood-only
      for (const item of FLOOD_JOB_ITEMS) {
        const due = dueDecision(await lastSuccess(item), thresholdDaysFor(item));
        if (!due.due) {
          items.push({
            item,
            mode: "live",
            status: "skipped",
            logLine: `skipped — ${due.reason}`,
            durationMs: 0,
          });
          continue;
        }
        const outcome = await runLoader(item, [], FLOOD_JOB_TIMEOUT_MINUTES * 60 * 1000);
        console.log(
          outcome.logLine ?? `${outcome.item} FAILED — ${errorHeadline(outcome.errorMessage)}`,
        );
        items.push(outcome);
      }
    } else {
      if (!client) throw new Error("a live run needs the run-record database (DATABASE_URL)");
      const directoryCount = await client.query("SELECT count(*)::int AS n FROM postcode_cache");
      const hasDirectory = directoryCount.rows[0].n > 0;

      const plan = [];
      const postcodesDue = dueDecision(
        await lastSuccess("load-postcodes"),
        thresholdDaysFor("load-postcodes"),
      );
      plan.push({ item: "load-postcodes", due: postcodesDue, args: [] });

      const targets = { sold: new Set(), crime: new Set(), epc: new Set() };
      const soldRows = await client.query("SELECT DISTINCT postcode FROM price_paid");
      soldRows.rows.forEach((r) => targets.sold.add(r.postcode));
      const answerRows = await client.query(
        "SELECT postcode, answers FROM postcode_cache WHERE answers IS NOT NULL",
      );
      for (const row of answerRows.rows) {
        if (row.answers && "crime" in row.answers) targets.crime.add(row.postcode);
        if (row.answers && "epc" in row.answers) targets.epc.add(row.postcode);
      }
      if (targets.sold.size === 0 && targets.crime.size === 0 && targets.epc.size === 0) {
        GOLDEN_POSTCODES.forEach((pc) => {
          targets.sold.add(pc);
          targets.crime.add(pc);
          targets.epc.add(pc);
        });
      }
      // Sold prices' monthly entry invokes the loader's
      // --update mode with no postcode arguments (Price Paid
      // national step, gap 8): since the national pass filed
      // the whole register, the monthly refresh is one small
      // update file applied by transaction id, not a full-file
      // stream per filed postcode. The item's name, cadence and
      // digest parsing are unchanged — the runner's record for
      // it stands exactly as before, and the loader stamps its
      // own outcome as well (the cron path runs it standalone).
      // The per-postcode mode itself is NOT retired: the
      // brain's on-demand path and the fixture pass above still
      // use it.
      for (const [item, set, loaderArgs] of [
        ["load-sold-prices", targets.sold, ["--update"]],
        ["load-crime", targets.crime, [...targets.crime]],
        ["load-epc", targets.epc, [...targets.epc]],
      ]) {
        void set;
        plan.push({
          item,
          due: dueDecision(await lastSuccess(item), thresholdDaysFor(item)),
          args: loaderArgs,
        });
      }
      plan.push({
        item: "load-schools",
        due: dueDecision(await lastSuccess("load-schools"), thresholdDaysFor("load-schools")),
        args: [],
      });
      plan.push({
        item: "load-health",
        due: dueDecision(await lastSuccess("load-health"), thresholdDaysFor("load-health")),
        args: [],
      });
      // Nurseries (plan step M5.17) are quarterly: Ofsted's
      // childcare register publishes twice a year (as at
      // 30 June and 31 December), so the quarterly class is
      // the coarsest timed class that still discovers each
      // new edition within one cycle — the OS Greenspace
      // twice-a-year precedent. The loader positions settings
      // from the postcode directory, so like schools and
      // health it is NOT directory-free: the empty-directory
      // skip below applies to it.
      plan.push({
        item: "load-nurseries",
        due: dueDecision(await lastSuccess("load-nurseries"), thresholdDaysFor("load-nurseries")),
        args: [],
      });
      // The M5.2 planning and heritage datasets, the M5.3
      // nature designations, the M5.5 transport stops and
      // the M5.6 nearby places are quarterly, on the
      // postcode directory's 70-day rhythm — they file
      // shapes and points from their own files and never
      // join onto the directory, so the empty-directory
      // skip below does not apply to them. The M5.14
      // tribunal building-safety decisions join them: a
      // small corpus re-read whole each pass from GOV.UK,
      // filing by case reference. Four former members of
      // this loop left it: the EV chargers moved to the
      // monthly class below at M5.15 (Open Charge Map
      // changes daily), and the five flood layers left at
      // the Dec 2026 refresh audit for the separate
      // quarterly flood job (planned as floodJob entries
      // just after this loop) — and priority habitats,
      // flood defences and streets left at the same audit
      // for the gated class (planned as gated entries just
      // after this loop too).
      for (const item of [
        "load-planning-areas",
        "load-green-belt",
        "load-heritage",
        "load-nature-designations",
        "load-transport",
        "load-osm-places",
        "load-os-greenspace",
        "load-tribunal-building-safety",
      ]) {
        plan.push({
          item,
          due: dueDecision(await lastSuccess(item), thresholdDaysFor(item)),
          args: [],
        });
      }
      // The five flood layers (Dec 2026 refresh audit) are
      // floodJob entries in the monthly timed run: they are
      // recorded and emailed as SKIPPED, with the date they
      // last filed — the prompt that the separate quarterly
      // flood job is due. They never run here.
      for (const item of FLOOD_JOB_ITEMS) {
        plan.push({ item, floodJob: true, args: [] });
      }
      // Streets (M8.3) is a gated job at the Dec 2026
      // refresh audit: the timer runs it only when the
      // freshness check reports a Geofabrik extract newer
      // than the filed edition — never on a clock. The plan
      // entry exists so every run's record and email lists
      // it, as SKIPPED with the gate's reason when it does
      // not run.
      plan.push({ item: "load-streets", gated: true, args: [] });
      // Flood defences (M6.27) is a gated job at the Dec
      // 2026 refresh audit: the timer runs it only when the
      // freshness check reports a count outside the ±10%
      // band around the filed count — never on a clock.
      plan.push({ item: "load-flood-defences", gated: true, args: [] });
      // Priority habitats (M5.3) is a gated job at the Dec
      // 2026 refresh audit: the timer runs it only when the
      // freshness check reports an inventory version newer
      // than the filed edition — never on a clock.
      plan.push({ item: "load-priority-habitats", gated: true, args: [] });
      // EV chargers (M5.7) are monthly since M5.15 (D19): Open
      // Charge Map changes daily, so the quarterly rhythm was
      // the one cadence that did not match its publisher.
      plan.push({
        item: "load-ev-chargers",
        due: dueDecision(
          await lastSuccess("load-ev-chargers"),
          thresholdDaysFor("load-ev-chargers"),
        ),
        args: [],
      });
      // The picking index (plan step M7.15B). The sales
      // pass is a monthly FULL re-extract of the Price
      // Paid complete file under its own 180-minute
      // schedule timeout: it streams the file itself and
      // files address parts only — it never reads the
      // postcode directory and never writes price_paid,
      // so it is directory-free like the shape loaders.
      plan.push({
        item: "load-picking-index",
        due: dueDecision(
          await lastSuccess("load-picking-index"),
          thresholdDaysFor("load-picking-index"),
        ),
        args: [],
      });
      // The EPC half of the picking index is an OPERATOR
      // entry, on the noise precedent: the register's
      // bulk file sits behind the register's own sign-in,
      // so the timer cannot fetch it — the founder
      // downloads it and runs the loader by hand. The
      // plan entry exists so every monthly run's record
      // and email lists it as SKIPPED with the date it
      // last filed: the standing prompt to download and
      // file a fresh copy. Its schedule entry stays
      // monthly so its staleness threshold is the monthly
      // one wherever it is read.
      plan.push({ item: "load-epc-index", operator: true, args: [] });
      // Census 2021 (plan step M5.8) is the static class:
      // due exactly once, when it has never loaded, and
      // never automatically again — the nomis-census canary
      // watches for a republication, and a re-file after one
      // is a manual operator re-run. It files by MSOA code
      // from its own files, so it is directory-free too.
      plan.push({
        item: "load-census",
        due: dueDecision(await lastSuccess("load-census"), thresholdDaysFor("load-census")),
        args: [],
      });
      // The M5.16 LSOA Census base totals are the static
      // class too (a Census-Day filing, like the census
      // itself), and directory-free: they file by LSOA code
      // from the same bulk zips.
      plan.push({
        item: "load-lsoa-bases",
        due: dueDecision(await lastSuccess("load-lsoa-bases"), thresholdDaysFor("load-lsoa-bases")),
        args: [],
      });
      // Council tax (plan step M5.10) is the manual class
      // the static pattern was named for: a seed filed by
      // hand from the publishers' annual releases, due
      // exactly once and never automatically again — the
      // operator re-runs it each spring when the new year's
      // releases land, and the mhclg-council-tax canary
      // watches for both the new release and a revision of
      // the filed one. It files by billing-authority code
      // from its own sources, so it is directory-free.
      plan.push({
        item: "load-council-tax",
        due: dueDecision(
          await lastSuccess("load-council-tax"),
          thresholdDaysFor("load-council-tax"),
        ),
        args: [],
      });
      // The M5.16 benefits loaders are the monthly class
      // (25 days, like crime and sold prices): the Claimant
      // Count publishes monthly; Universal Credit data
      // points publish quarterly, so most monthly UC runs
      // file only the re-file window. Two separate items
      // under the one step (the flood precedent): the UC
      // loader's Stat-Xplore key dependency must never
      // stall the keyless claimant filing. Both file by
      // LSOA from their own sources — directory-free.
      plan.push({
        item: "load-claimant-count",
        due: dueDecision(
          await lastSuccess("load-claimant-count"),
          thresholdDaysFor("load-claimant-count"),
        ),
        args: [],
      });
      plan.push({
        item: "load-dwp-uc",
        due: dueDecision(await lastSuccess("load-dwp-uc"), thresholdDaysFor("load-dwp-uc")),
        args: [],
      });
      // Company ownership (plan step M5.13) is the monthly
      // class too: CCOD/OCOD republish monthly and the
      // Companies House snapshot with them, and each pass
      // replaces both datasets wholesale. It files its own
      // tables from its own sources — directory-free. (The
      // data files as preparation only: the
      // COMPANY_OWNERSHIP_ENABLED flag gates everything
      // user-facing, per decision D18.)
      plan.push({
        item: "load-company-ownership",
        due: dueDecision(
          await lastSuccess("load-company-ownership"),
          thresholdDaysFor("load-company-ownership"),
        ),
        args: [],
      });
      // London planning (D14, Phase 1) is the monthly
      // class too: the Datahub's 3-year window rolls, and
      // each pass re-pulls the window and upserts it
      // wholesale. It files its own tables from its own
      // source — directory-free. (The data files as
      // preparation only: the LONDON_PLANNING_ENABLED
      // flag gates everything user-facing.)
      plan.push({
        item: "load-planning-london",
        due: dueDecision(
          await lastSuccess("load-planning-london"),
          thresholdDaysFor("load-planning-london"),
        ),
        args: [],
      });
      // England crime totals (plan step M6.20, decision D39)
      // are the monthly class: Police.uk publishes a new
      // month on the same rhythm as the crime counts, and
      // each run counts only the months with no filed row
      // (the first fill is the 12-month backfill; the filed
      // rows are the resume state). The entry sits late in
      // the plan deliberately: its second job is embedding
      // the window figure into filed crime artefacts, and
      // that pass reads whatever this run's crime load (and
      // every earlier run) filed. It files its own table —
      // directory-free.
      plan.push({
        item: "load-crime-national",
        due: dueDecision(
          await lastSuccess("load-crime-national"),
          thresholdDaysFor("load-crime-national"),
        ),
        args: [],
      });
      // The M5.9 datasets are the static class too: IMD is a
      // decennial-style index watched by the govuk-iod canary,
      // PCM air is republished on a multi-year cycle watched by
      // its canary, and the Ofcom releases land twice a year,
      // watched by the ofcom canaries — each files exactly
      // once, then only on an operator re-run. IMD and air
      // file their own tables and are directory-free; broadband
      // and mobile merge into the postcode directory's answers,
      // so the empty-directory skip applies to them. Noise,
      // the fifth M5.9 dataset, is NOT here: since M5.15 (D19)
      // it is an operator job, planned as one just below.
      // Solar (plan step M5.18) joins the static class here:
      // PVGIS radiation databases revise on a multi-year cycle,
      // so the sampled grid files exactly once and a new
      // vintage is an operator re-run. Its cell set is derived
      // from the postcode directory, so it is NOT directory-free
      // either — the empty-directory skip applies to it too.
      for (const item of [
        "load-imd",
        "load-air-quality",
        "load-broadband",
        "load-mobile",
        "load-pvgis",
      ]) {
        plan.push({
          item,
          due: dueDecision(await lastSuccess(item), thresholdDaysFor(item)),
          args: [],
        });
      }
      // Noise (M5.9) is an operator job (M5.15 / D19): the
      // national Round 4 pass samples WCS tiles for hours, far
      // outside any timed window, and as a static-class loader
      // that had never succeeded it was due on EVERY run —
      // each monthly run would have burned its full timeout on
      // it, recorded FAILED and failed the whole run, for a job
      // progressing exactly as designed. The plan entry exists
      // so every run's record and email lists it as SKIPPED
      // with the date it last filed.
      plan.push({ item: "load-noise", operator: true, args: [] });
      const DIRECTORY_FREE = new Set([
        "load-planning-areas",
        "load-green-belt",
        "load-heritage",
        "load-nature-designations",
        "load-priority-habitats",
        "load-flood-zones",
        "load-flood-rivers-sea",
        "load-flood-surface-water",
        "load-flood-defences",
        "load-flood-rivers-sea-climate",
        "load-flood-surface-water-climate",
        "load-transport",
        "load-osm-places",
        "load-streets",
        "load-os-greenspace",
        "load-ev-chargers",
        "load-census",
        "load-lsoa-bases",
        "load-claimant-count",
        "load-dwp-uc",
        "load-imd",
        "load-air-quality",
        "load-noise",
        "load-council-tax",
        "load-tribunal-building-safety",
        "load-company-ownership",
        "load-planning-london",
        "load-crime-national",
        "load-picking-index",
      ]);

      // The canary probes this run already ran, by probe item
      // name — the gated loaders' refresh gates read their
      // published edition from these, never a second call.
      const probeByItem = new Map(items.filter((i) => i.mode === "probe").map((i) => [i.item, i]));

      for (const step of plan) {
        // Operator jobs (M5.15 / D19) are never run by the
        // timer: the item is recorded and emailed as SKIPPED,
        // with the date the loader last filed, and nothing else
        // about the run depends on them.
        if (step.operator) {
          items.push({
            item: step.item,
            mode: "live",
            status: "skipped",
            logLine: operatorSkipLine(step.item, await lastSuccess(step.item)),
            durationMs: 0,
          });
          continue;
        }
        // Flood layers (Dec 2026 refresh audit) never run
        // inside the monthly timed run: the item is recorded
        // and emailed as SKIPPED, with the date the loader
        // last filed — the prompt that the separate quarterly
        // flood job is due.
        if (step.floodJob) {
          items.push({
            item: step.item,
            mode: "live",
            status: "skipped",
            logLine: floodJobSkipLine(step.item, await lastSuccess(step.item)),
            durationMs: 0,
          });
          continue;
        }
        // Gated loaders (Dec 2026 refresh audit) run only
        // when their refresh gate reports a new edition —
        // never on a clock. A gate that cannot be read is
        // never a reason to run: the item is recorded and
        // emailed as SKIPPED with the reason, and nothing
        // else about the run depends on it.
        if (step.gated) {
          const gate = await refreshGate(step.item, { probes: probeByItem, client });
          if (!gate.due) {
            items.push({
              item: step.item,
              mode: "live",
              status: "skipped",
              logLine: `skipped — ${gate.reason}`,
              durationMs: 0,
            });
            continue;
          }
        } else if (!step.due.due) {
          items.push({
            item: step.item,
            mode: "live",
            status: "skipped",
            logLine: `skipped — ${step.due.reason}`,
            durationMs: 0,
          });
          continue;
        }
        if (step.item !== "load-postcodes" && !DIRECTORY_FREE.has(step.item) && !hasDirectory) {
          items.push({
            item: step.item,
            mode: "live",
            status: "skipped",
            logLine: "skipped — no postcode directory to join onto",
            durationMs: 0,
          });
          continue;
        }
        const outcome = await runLoader(step.item, step.args, timeoutMsFor(step.item));
        console.log(
          outcome.logLine ?? `${outcome.item} FAILED — ${errorHeadline(outcome.errorMessage)}`,
        );
        items.push(outcome);
      }
    }
  }

  const { status, subject } = summariseRun(run.kind, items);
  const bodies = buildEmailBodies(run, items, recordNote);
  const alert = noEmail
    ? { status: "not_required", error: null }
    : await sendRunEmail(subject, bodies.text, bodies.html);
  if (!noEmail && alert.status !== "sent") console.error(`ALERT FAILED: ${alert.error}`);

  if (client) {
    try {
      await recordItems(client, run.id, items);
      await closeRecord(client, run, items, alert);
    } catch (error) {
      recordNote = `run record fell back to file (${error.message})`;
      client = null;
    }
  }
  if (!client) {
    await appendFile(
      join(process.cwd(), "loader-runs-fallback.jsonl"),
      `${JSON.stringify({ run, items, alert, status, subject })}\n`,
    ).catch(() => {});
    if (recordNote) console.error(recordNote);
  }
  if (client) await client.end();

  console.log(subject.replace(/^\[Check My Next Home\] /, ""));
  process.exitCode = decideExitCode({ items, alertStatus: alert.status, noEmail });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`run-loaders FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
