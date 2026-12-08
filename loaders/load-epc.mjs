// Energy certificates loader (plan step M4.5). Option A, decided
// 12 Nov 2026: per-postcode lookups against the Get energy
// performance of buildings data API — no bulk full-load ingest.
// The monthly refresh of filed postcodes re-runs this search
// for each filed postcode (the runner, step M4.8). The API's
// deltas feed is probed by the canary in warning-only mode
// until its behaviour is characterised; it files nothing.
//
//   npm run load:epc -- "CM3 2JT" "E16 1GN"
//   npm run load:epc -- --verify-only "E16 1GN"
//   npm run load:epc -- --file tests/fixtures/epc "CM3 2JT" "E16 1GN"
//
// How it works:
//   1. Search the postcode (paged stubs), then fetch every
//      certificate in full — the stub has no floor area.
//      The fetches run concurrently, bounded (BUG-173),
//      and a certificate the register withdraws between
//      the search and the fetch is skipped and counted,
//      never fatal to the whole postcode's filing.
//   2. Minimise each certificate to the fields the product shows
//      (data protection: address-level EPC data is personal data,
//      so we hold only what the site uses). ALL certificates are
//      filed, disagreements included — the plan's check is that
//      6 Exeter Road keeps both of its certificates, 71 and 91
//      square metres, both band B. The minimisation was widened
//      at M6.14 (decision D33) by the register's six modelled
//      energy-cost fields — the principle is unchanged (hold
//      what the site uses); the site now uses these, served per
//      certificate with the assessment date, disagreements
//      whole. Widened again at M6.21 (decision D41) by the
//      certificate's suggested improvements: the register's
//      modelled steps, filed as published (see
//      improvementsOf below). Widened again at M6.26
//      (decision D48) by the certificate's recorded
//      construction descriptions — the seven element
//      groups' description text only (see constructionOf
//      below): the groups' per-element 0–5 efficiency
//      ratings are dropped at filing and never held, by
//      the recorded judgment that the site serves the
//      descriptions and nothing else from those groups.
//   3. File into the postcode's saved answers (postcode_cache
//      .answers, key "epc") inside one transaction, merging that
//      key only, then read back and re-check before commit.
//
// Licensing: certificate facts are Crown copyright under the Open
// Government Licence v3.0; the address fields are Ordnance Survey
// and Royal Mail copyright, used under the service's permitted
// energy-performance purposes (see the fixture README).
//
// Live mode reads the API token from EPC_API_TOKEN (Key K9). The
// token is used as a bearer header and is never logged.

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createLoaderResume } from "./loader-resume.mjs";
import { DISK_GATE_REFUSAL_EXIT_CODE, isDiskGateRefusal } from "./disk-gate.mjs";
import { isTransientFetchError, TRANSIENT_RETRY_BUDGET_MS } from "./flood-resume.mjs";
import {
  createBatchWatch,
  createProgressLogger,
  formatCount,
  formatDuration,
} from "./progress.mjs";

const API_BASE = "https://api.get-energy-performance-data.communities.gov.uk";
const SOURCE_NAME = "Get energy performance of buildings data (MHCLG)";

// Golden expectations. 6 Exeter Road's two certificates disagree
// on floor area (71 vs 91 sq m, both band B) and both must be
// filed; 19 Birkdale Rise's certificate is band B, 141 sq m,
// registered 2022-10-07. Historical facts — they hold in fixture
// mode and live mode alike. The cost totals (M6.14, D33) are the
// register's modelled annual energy costs summed over heating,
// hot water and lighting, current and potential, per certificate
// at the address: Exeter's pair model £351 and £1,104 a year —
// the disagreement the brain serves whole — and Flat 4, Minerva
// House's certificate models £278 on both sides.
const GOLDEN = {
  "E16 1GN": {
    address: "6 Exeter Road",
    floorAreas: [71, 91],
    band: "B",
    costCurrent: [351, 1104],
    costPotential: [351, 1104],
  },
  "CM3 2JT": {
    address: "19 Birkdale Rise",
    floorAreas: [141],
    band: "B",
    costCurrent: [489],
    costPotential: [455],
  },
  "KT17 1FH": {
    address: "Flat 4 Minerva House",
    floorAreas: [70],
    band: "B",
    costCurrent: [278],
    costPotential: [278],
  },
};

// The register publishes each cost as { value, currency } —
// annual pounds on its own modelled basis (standard occupancy
// and heating pattern, fuel prices at the assessment date).
// File the value only when the currency is GBP; anything else
// is not a figure the product can serve, and files as null.
function costOf(doc, key) {
  const cost = doc[key];
  if (cost === null || typeof cost !== "object") return null;
  if (cost.currency !== "GBP") return null;
  return typeof cost.value === "number" && Number.isFinite(cost.value) ? cost.value : null;
}

// The certificate's suggested improvements (M6.21, decision
// D41): the register's modelled steps, in register sequence.
// Filed per measure: its sequence, its type code, its
// improvement number, its category, its typical saving (the
// same GBP guard as the costs — a non-GBP saving files null,
// never converted), its indicative cost string exactly as
// published, and both cumulative ratings after the step
// (each assumes every preceding step done). The improvement
// NUMBER files as published; its name resolves at serve time
// from the register schema's published list (lib/epc-
// improvements.ts) — the API returns no text for a measure.
// The category files but never serves: the group labels the
// category codes carry differ across schema vintages.
// A certificate with no published steps files null — the
// named no-measures state the brain serves.
function improvementsOf(doc) {
  const steps = doc.suggested_improvements;
  if (!Array.isArray(steps)) return null;
  const filed = steps
    .filter((step) => step !== null && typeof step === "object")
    .map((step) => ({
      sequence: typeof step.sequence === "number" ? step.sequence : null,
      improvementType: typeof step.improvement_type === "string" ? step.improvement_type : null,
      improvementNumber:
        typeof step.improvement_details?.improvement_number === "number"
          ? step.improvement_details.improvement_number
          : null,
      improvementCategory:
        typeof step.improvement_category === "number" ? step.improvement_category : null,
      typicalSaving:
        step.typical_saving !== null &&
        typeof step.typical_saving === "object" &&
        step.typical_saving.currency === "GBP" &&
        typeof step.typical_saving.value === "number" &&
        Number.isFinite(step.typical_saving.value)
          ? step.typical_saving.value
          : null,
      indicativeCost: typeof step.indicative_cost === "string" ? step.indicative_cost : null,
      energyRatingAfter:
        typeof step.energy_performance_rating === "number" ? step.energy_performance_rating : null,
      environmentalRatingAfter:
        typeof step.environmental_impact_rating === "number"
          ? step.environmental_impact_rating
          : null,
    }))
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  return filed.length > 0 ? filed : null;
}

// The certificate's recorded construction descriptions
// (M6.26, decision D48): the register's own words for how
// the home is built, in the seven element groups — walls,
// roofs and floors and main heating as lists of entries,
// windows, lighting and hot water as single entries. Each
// entry carries a description (a plain string on some
// vintages, a { value, language } object on others —
// unwrapped exactly as dwelling_type is below) and the
// group's per-element 0–5 efficiency ratings. ONLY the
// description files: the ratings are dropped here and
// never held (0 means not applicable on the register's
// own scale, and the numbers are verdict-shaped — the
// site serves the words, D48). A group the register does
// not publish for the certificate files null — the named
// absence the brain serves, never a value borrowed from
// another certificate. A U-value exists only as text
// inside a new-build SAP description ("Average thermal
// transmittance 0.27 W/m²K"); it files as part of that
// text, never extracted into a number.
function descriptionOf(entry) {
  if (entry === null || typeof entry !== "object") return null;
  const description = entry.description;
  if (typeof description === "string") return description;
  if (description !== null && typeof description === "object")
    return typeof description.value === "string" ? description.value : null;
  return null;
}

function descriptionsOf(group) {
  if (!Array.isArray(group)) return null;
  const descriptions = group
    .map((entry) => descriptionOf(entry))
    .filter((description) => typeof description === "string");
  return descriptions.length > 0 ? descriptions : null;
}

function constructionOf(doc) {
  return {
    walls: descriptionsOf(doc.walls),
    roofs: descriptionsOf(doc.roofs),
    floors: descriptionsOf(doc.floors),
    windows: descriptionOf(doc.windows),
    lighting: descriptionOf(doc.lighting),
    mainHeating: descriptionsOf(doc.main_heating),
    hotWater: descriptionOf(doc.hot_water),
  };
}

function minimise(stub, doc) {
  // dwelling_type arrives as a plain string on newer certificates
  // and as a { value, language } object on older ones — file the
  // words either way.
  const dwelling = doc.dwelling_type;
  return {
    certificateNumber: stub.certificateNumber,
    addressLine1: doc.address_line_1 ?? stub.addressLine1 ?? null,
    addressLine2: doc.address_line_2 ?? stub.addressLine2 ?? null,
    addressLine3: doc.address_line_3 ?? stub.addressLine3 ?? null,
    postTown: doc.post_town ?? stub.postTown ?? null,
    postcode: doc.postcode ?? stub.postcode,
    uprn: doc.uprn ?? stub.uprn ?? null,
    band: doc.current_energy_efficiency_band ?? stub.currentEnergyEfficiencyBand ?? null,
    ratingCurrent: doc.energy_rating_current ?? null,
    potentialBand: doc.potential_energy_efficiency_band ?? null,
    // The potential SCORE beside the potential band, widened
    // in by the parity fix batch (18 Nov 2026): the results
    // page's EPC line states the potential in the sample's
    // form — "potential to reach A (91)" — and the band alone
    // cannot carry the figure. Optional in the artefact for
    // the usual reason: filings made before this widening do
    // not carry it, and a certificate read from one serves
    // the band without the score until re-filed.
    ratingPotential: doc.energy_rating_potential ?? null,
    totalFloorArea: doc.total_floor_area ?? null,
    dwellingType:
      typeof dwelling === "object" && dwelling !== null
        ? (dwelling.value ?? null)
        : (dwelling ?? null),
    // Kept so the site can label a predicted (SAP) rating as
    // predicted, per decision D7 — never shown as a bare fact.
    assessmentType: doc.assessment_type ?? null,
    registrationDate: doc.registration_date ?? stub.registrationDate ?? null,
    // The register's modelled annual energy costs, widened in
    // at M6.14 (decision D33): heating, hot water and lighting,
    // current and potential, in pounds as published.
    heatingCostCurrent: costOf(doc, "heating_cost_current"),
    hotWaterCostCurrent: costOf(doc, "hot_water_cost_current"),
    lightingCostCurrent: costOf(doc, "lighting_cost_current"),
    heatingCostPotential: costOf(doc, "heating_cost_potential"),
    hotWaterCostPotential: costOf(doc, "hot_water_cost_potential"),
    lightingCostPotential: costOf(doc, "lighting_cost_potential"),
    // The certificate's suggested improvements, widened in
    // at M6.21 (decision D41) — the register's modelled
    // steps, filed as published (see improvementsOf).
    suggestedImprovements: improvementsOf(doc),
    // The certificate's recorded construction descriptions,
    // widened in at M6.26 (decision D48) — the register's
    // own words per element group, descriptions only (see
    // constructionOf).
    construction: constructionOf(doc),
  };
}

const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// BUG-385: a transient fetch failure is retried for up to 30
// minutes (TRANSIENT_RETRY_BUDGET_MS, founder-ordered 27 Nov
// 2026) — the same retry the flood loaders got in BUG-384.
// Past the budget the original error fails the run and it
// waits. The delay caps at the last schedule entry; a test
// may pass delaysMs: [] for instant retries. Non-transient
// failures throw at once (see isTransientFetchError). `init`
// is the fetch init, or a function returning a fresh one
// per attempt (a caller passing an AbortSignal.timeout
// needs a new signal each retry — a fired one stays
// aborted).
/**
 * @param {string} url
 * @param {string} what
 * @param {{ delaysMs?: number[], onRetry?: ((error: Error, attempt: number, delay: number, what: string) => void) | null, retryBudgetMs?: number, init?: any }} [opts]
 */
export async function fetchResponse(
  url,
  what,
  {
    delaysMs = RETRY_DELAYS_MS,
    onRetry = null,
    retryBudgetMs = TRANSIENT_RETRY_BUDGET_MS,
    init = undefined,
  } = {},
) {
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      const response = await fetch(url, typeof init === "function" ? init() : init);
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for ${what}`);
        error.status = response.status;
        throw error;
      }
      return response;
    } catch (error) {
      if (!isTransientFetchError(error)) throw error;
      if (Date.now() - startedAt >= retryBudgetMs) throw error;
      const delay =
        delaysMs.length === 0 ? 0 : delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
      onRetry?.(error, attempt, delay, what);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * @param {string} path
 * @param {string} token
 * @param {{ delaysMs?: number[], onRetry?: ((error: Error, attempt: number, delay: number, what: string) => void) | null, retryBudgetMs?: number }} [opts]
 */
export async function apiGet(path, token, { delaysMs, onRetry, retryBudgetMs } = {}) {
  let response;
  try {
    response = await fetchResponse(`${API_BASE}${path}`, `the EPC API request (${path})`, {
      delaysMs,
      onRetry,
      retryBudgetMs,
      init: { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } },
    });
  } catch (error) {
    // A 404 is the register saying "no such certificate" —
    // the caller's null, not a failure. Any other HTTP
    // failure keeps the helper's own message (with the
    // status carried, as fetchResponse stamps it).
    if (error?.status === 404) return null;
    if (typeof error?.status === "number")
      throw Object.assign(new Error(`EPC API request failed: HTTP ${error.status} (${path})`), {
        status: error.status,
      });
    throw error;
  }
  return response.json();
}

// The certificate fetches run CONCURRENTLY, bounded
// (BUG-173, 23 Nov 2026): the serial form — one fetch
// per certificate with a 100 ms pause after each — took
// minutes on a certificate-rich postcode, so the area
// part's bounded wait for the on-the-spot load expired
// on every visit and the section served its not-filed
// state forever (the audit's flat 10.0 s, cold and warm
// alike: a not-filed EPC section is never bundle-cached,
// so every visit re-joined the same unfinished load).
// Eight in flight keeps the register's load bounded
// while a few hundred certificates land in seconds;
// the results are collected by stub index, so the
// filed order stays the register's search order.
const CERT_FETCH_CONCURRENCY = 8;

/**
 * @param {string} postcode
 * @param {string} token
 * @param {{ progress?: import("./progress.mjs").ProgressLogger | null, delaysMs?: number[], onRetry?: ((error: Error, attempt: number, delay: number, what: string) => void) | null, retryBudgetMs?: number }} [options]
 */
export async function liveCertificates(
  postcode,
  token,
  { progress = null, delaysMs, onRetry, retryBudgetMs } = {},
) {
  // BUG-265: the search is the run's first step — a stage
  // marker naming the postcode.
  progress?.stage(`searching the register for ${postcode}`);
  const retryOpts = { delaysMs, onRetry, retryBudgetMs };
  const stubs = [];
  let page = 1;
  for (;;) {
    const result = await apiGet(
      `/api/domestic/search?postcode=${encodeURIComponent(postcode)}&current_page=${page}&page_size=5000`,
      token,
      retryOpts,
    );
    if (result === null) return { certificates: [], skipped: 0 };
    stubs.push(...(result.data ?? []));
    if (page >= (result.pagination?.totalPages ?? 1)) break;
    page += 1;
  }
  // BUG-265: the certificate fetches are the run's long
  // phase — the stub count is the genuine total, so the
  // tally carries a real percentage, a line every tenth
  // of the fetch, a heartbeat every 10 certificates, and
  // a warning for a fetch that takes more than 3x the
  // recent average.
  const fetchTally = progress?.tally({
    label: "fetch certificates",
    total: stubs.length,
    every: Math.max(1, Math.ceil(stubs.length / 10)),
    unit: "certificates",
  });
  const fetchWatch = createBatchWatch();
  let fetched = 0;
  const byIndex = new Array(stubs.length).fill(null);
  let skipped = 0;
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < stubs.length) {
      const index = nextIndex;
      nextIndex += 1;
      const stub = stubs[index];
      const started = Date.now();
      const doc = await apiGet(
        `/api/certificate?certificate_number=${encodeURIComponent(stub.certificateNumber)}`,
        token,
        retryOpts,
      );
      const { tookMs, averageMs, slow } = fetchWatch.observe(Date.now() - started);
      fetched += 1;
      fetchTally?.tick(fetched);
      progress?.heartbeat({ stage: "fetch", done: fetched, total: stubs.length });
      if (slow && tookMs >= 1000) {
        progress?.warning({
          what: "certificate fetch duration",
          value: `certificate ${stub.certificateNumber} took ${formatDuration(tookMs)}`,
          threshold: `3x recent average ${formatDuration(averageMs)}`,
        });
      }
      if (doc === null) {
        // The register listed the certificate and then
        // withdrew it (a superseded assessment): the
        // search answer was stale, not the load broken.
        // The old form threw here and filed NOTHING —
        // every later check restarted the same doomed
        // load and burned its whole wait again. The
        // certificate is skipped and counted instead:
        // what files is what the register actually
        // serves for the postcode now.
        skipped += 1;
        continue;
      }
      byIndex[index] = minimise(stub, doc.data ?? doc);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CERT_FETCH_CONCURRENCY, stubs.length) }, () => worker()),
  );
  fetchTally?.finish(fetched);
  return { certificates: byIndex.filter((cert) => cert !== null), skipped };
}

async function fixtureCertificates(postcode, fileDir, fixture) {
  const entry = fixture.postcodes[postcode];
  if (!entry)
    throw new Error(
      `${postcode}: not covered by the fixture (${Object.keys(fixture.postcodes).join(", ")})`,
    );
  const search = JSON.parse(await readFile(join(fileDir, entry.searchFile), "utf8"));
  const certificates = [];
  for (const stub of search.data ?? []) {
    const raw = await readFile(join(fileDir, "certs", `${stub.certificateNumber}.json`), "utf8");
    const doc = JSON.parse(raw);
    certificates.push(minimise(stub, doc.data ?? doc));
  }
  return certificates;
}

// One postcode's fetch, golden-checked, as the answer the
// filing merges into postcode_cache — the per-postcode unit
// the resume stages (see beginFiling): the fetch is the
// run's long phase (hundreds of certificate fetches on a
// rich postcode), and the staged answer is what a resumed
// run reuses instead of fetching again.
/**
 * @param {{ fixture?: any, fileDir?: string | null, token?: string | null, pc: string, progress?: import("./progress.mjs").ProgressLogger | null, delaysMs?: number[], onRetry?: ((error: Error, attempt: number, delay: number, what: string) => void) | null, retryBudgetMs?: number }} options
 */
export async function fetchPostcodeAnswer({
  fixture = null,
  fileDir = null,
  token = null,
  pc,
  progress = null,
  delaysMs,
  onRetry,
  retryBudgetMs,
}) {
  const { certificates, skipped } = fixture
    ? { certificates: await fixtureCertificates(pc, fileDir, fixture), skipped: 0 }
    : await liveCertificates(pc, token, { progress, delaysMs, onRetry, retryBudgetMs });
  checkGolden(pc, certificates);
  return {
    answer: {
      certificates,
      certificateCount: certificates.length,
      sourceName: SOURCE_NAME,
      sourceDate: new Date().toISOString().slice(0, 10),
      loadedAt: new Date().toISOString(),
    },
    skipped,
  };
}

// --- filing ------------------------------------------------------------

// Stage, merge, swap — with resume support (BUG-368): each
// postcode's fetched answer is staged into the PERSISTENT
// epc_stage table as it lands (migration 0048 — the parent
// adds the table at merge time; beginFiling still creates it,
// so the loader works on a database the migration has not
// yet reached), and a loader_checkpoint row records the last
// fully staged postcode, so a killed run resumes from the
// next unstaged postcode instead of re-fetching the register.
//
// THE RESUME UNITS. The edition is the run's date: the
// register carries no edition of its own, and the answer's
// sourceDate is the fetch date, so a run resumed on a later
// day discards the staged answers and fetches fresh —
// correct, since the register may have moved overnight. The
// expected count is the run's postcode list, known up front,
// so a run with a different list length discards too. The
// staging is per postcode (one row, seq = the postcode's
// ordinal in the staged set), so a run with the same length
// but a different postcode set still reuses exactly the
// staged postcodes it shares with the earlier run and fetches
// the rest. The filing merge itself is unchanged: one
// transaction merging the epc key into each postcode's
// answers, read back and golden-checked before commit, and a
// successful merge clears staging + checkpoint together
// (BUG-248 atomicity unchanged: the live answers change only
// on that complete, verified merge).
/**
 * Open the filing run's database client and resume handle
 * (BUG-368). The client is injectable so the resume tests
 * can file against a fake database; production passes none
 * and a real client is opened as before.
 *
 * @param {import("./progress.mjs").ProgressLogger | null} [progress]
 * @param {{ restart?: boolean, client?: any }} [options]
 */
export async function beginFiling(
  progress = null,
  { restart = false, client: injectedClient = null } = {},
) {
  const client = injectedClient ?? new pg.Client({ connectionString: process.env.DATABASE_URL });
  const ownsClient = !injectedClient;
  if (ownsClient) await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS epc_stage (
         postcode text, answer jsonb NOT NULL, skipped integer NOT NULL DEFAULT 0,
         seq bigint NOT NULL, UNIQUE (seq)
       ) TABLESPACE staging_space`,
    );
  } catch (error) {
    if (ownsClient) await client.end().catch(() => {});
    throw error;
  }
  const resume = createLoaderResume(client, {
    loader: "load-epc",
    stageTable: "epc_stage",
    progress,
    restart,
  });
  let staged = 0;
  let seqNext = 0;
  let edition = null;
  let expected = null;
  /** @type {{ resumed: boolean, reason?: string, checkpoint?: any, prefix?: boolean }} */
  let resumePrep = { resumed: false };
  let stagedRows = [];
  return {
    resumePrep: () => resumePrep,
    resumeNote: () => resume.resumeNote(),
    // The staged answers the resumed run reuses — loaded by
    // prepareResume, each golden-checked as it is read back,
    // so a staged answer that no longer proves itself is a
    // loud failure, never a silent filing.
    stagedAnswers: () => stagedRows,
    // Decide, from the run's date and postcode count and the
    // staged rows, whether this run resumes or starts from
    // zero. Called once, before the first postcode is fetched.
    async prepareResume(ed, expectedCount) {
      edition = ed;
      expected = expectedCount;
      resumePrep = await resume.prepare({ edition, expected });
      stagedRows = [];
      if (resumePrep.resumed) {
        const cp = resumePrep.checkpoint;
        staged = cp.filed_count;
        seqNext = cp.filed_count;
        const { rows } = await client.query(
          "SELECT postcode, answer, skipped FROM epc_stage ORDER BY seq",
        );
        for (const row of rows) {
          const answer = typeof row.answer === "string" ? JSON.parse(row.answer) : row.answer;
          checkGolden(row.postcode, answer.certificates);
          stagedRows.push({ postcode: row.postcode, answer, skipped: row.skipped ?? 0 });
        }
      }
      return resumePrep;
    },
    // Stage one postcode's fetched answer and checkpoint it —
    // one progress line per committed postcode, never per
    // certificate. The insert and the checkpoint are separate
    // statements (the AQMA shape): a kill between them leaves
    // a staged row past the checkpoint, which prepare() trims,
    // so the resumed run re-fetches exactly that postcode.
    async stageAnswer(pc, answer, skipped) {
      const seq = seqNext;
      seqNext += 1;
      await client.query(
        "INSERT INTO epc_stage (postcode, answer, skipped, seq) VALUES ($1, $2::jsonb, $3, $4)",
        [pc, JSON.stringify(answer), skipped, seq],
      );
      staged += 1;
      if (edition) {
        await resume.checkpoint({
          edition,
          expected,
          nextStartIndex: staged,
          read: staged,
          filed: staged,
          state: {},
          unit: "postcodes",
        });
      }
    },
    // File every answer in the map — the merge the loader
    // always ran, unchanged except that it now clears the
    // staging + checkpoint on success, and its failure line
    // carries the resume note.
    async finishFiling(postcodes, answers) {
      // TEMPORARY BUG-436 diagnostic logging — remove once
      // the served spawn/filing rejection is named. Marks
      // entry into the filing step so the served child's
      // stdout shows whether the run reached filing at all
      // (the disk gate runs next and refuses with staging +
      // checkpoint standing, so without this line a gate
      // refusal and a pre-filing death look identical).
      progress?.stage("filing · finishFiling entered");
      try {
        // BUG-412: the pre-filing disk gate — measure what
        // this filing will cost against the disk before the
        // swap starts. A refusal throws DiskGateRefusal and
        // leaves staging + checkpoint standing; nothing live
        // is touched.
        await resume.checkDiskGate();
        await client.query("BEGIN");
        // BUG-265: the filing is one transaction per run — a
        // stage marker naming the postcodes it files.
        progress?.stage(`filing ${formatCount(postcodes.length)} EPC answers`);
        try {
          // BUG-390: the update loop previously ran silent —
          // a tally over it, plus a line per sub-step, so a
          // long filing shows its progress.
          const filingTally = progress?.tally({
            label: "filing",
            total: postcodes.length,
            every: Math.max(1, Math.ceil(postcodes.length / 10)),
            unit: "answers",
          });
          let filedCount = 0;
          for (const pc of postcodes) {
            const res = await client.query(
              "UPDATE postcode_cache SET answers = answers || $1::jsonb WHERE postcode = $2",
              [JSON.stringify({ epc: answers.get(pc) }), pc],
            );
            if (res.rowCount === 0)
              throw new Error(
                `${pc}: not in the postcode directory — run the postcode loader (step M4.1) first`,
              );
            filedCount += 1;
            filingTally?.tick(filedCount);
          }
          filingTally?.finish(filedCount);
          progress?.stage("filing · verifying filed answers");
          for (const pc of postcodes) {
            const res = await client.query(
              "SELECT answers->'epc' AS epc FROM postcode_cache WHERE postcode = $1",
              [pc],
            );
            const filed = res.rows[0]?.epc;
            if (!filed || filed.certificateCount !== answers.get(pc).certificateCount)
              throw new Error(
                `${pc}: the filed EPC answer does not match the fetched certificates — rolling back`,
              );
            checkGolden(pc, filed.certificates);
          }
          progress?.stage("filing · filed answers verified");
          await client.query("COMMIT");
          progress?.stage(
            `filing · swap committed · ${formatCount(postcodes.length)} EPC answers live`,
          );
        } catch (error) {
          // BUG-265: the filing transaction rolls back, so
          // nothing is filed on failure.
          progress?.failed({
            stage: "file",
            filed: 0,
            total: postcodes.length,
            error,
            resume: resume.resumeNote(),
          });
          await client.query("ROLLBACK");
          throw error;
        }
        // The run is complete: staging + checkpoint go together,
        // so nothing is left behind for the next run.
        await resume.clear();
      } finally {
        if (ownsClient) await client.end().catch(() => {});
      }
    },
    async abortFiling() {
      // The staging + checkpoint STAY: they are the next run's
      // resume point. A run that never prepared leaves whatever
      // a previous run left, and the next run's prepare()
      // validates or discards it.
      if (ownsClient) await client.end().catch(() => {});
    },
  };
}

// Canonical stringify for golden comparisons: object keys
// sorted recursively, array order preserved (register order
// is a product rule, so arrays stay significant). The golden
// checks run twice — once on the in-memory certificates and
// once on the read-back of the filed artefact — and the
// artefact lives in a jsonb column, whose key order is
// PostgreSQL's own (by key length, then bytewise), NOT the
// order minimise() built. A plain JSON.stringify comparison
// therefore passes the in-memory check and fails the
// read-back on identical values (the M6.26 gate failure:
// expected walls, roofs, floors…; found roofs, walls,
// floors…). Every golden comparison that involves an object
// goes through this, never bare JSON.stringify.
export function canonicalStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const entries = Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`);
  return `{${entries.join(",")}}`;
}

function annualCost(cert, side) {
  const parts = [
    cert[`heatingCost${side}`],
    cert[`hotWaterCost${side}`],
    cert[`lightingCost${side}`],
  ];
  if (parts.some((p) => typeof p !== "number")) return null;
  return parts.reduce((a, b) => a + b, 0);
}

// The suggested-improvements goldens (M6.21, D41), per
// certificate number. Birkdale's certificate carries exactly
// two steps — solar water heating then solar photovoltaic
// panels — and the pair is the standing warning against the
// half-figure: the first step's £34 saving alone is NOT the
// certificate's story (the steps together lift the rating to
// 93, band A), and the sample report's "save about £34 a
// year" line is barred from ever becoming a golden. Exeter's
// two certificates and Minerva Flat 4's publish no steps:
// each files null, the named no-measures state.
const MEASURES_GOLDEN = {
  "2490-1633-0432-1002-3023": [
    {
      sequence: 1,
      improvementType: "N",
      improvementNumber: 19,
      typicalSaving: 34,
      indicativeCost: "£4,000 - £6,000",
      energyRatingAfter: 86,
      environmentalRatingAfter: 87,
    },
    {
      sequence: 2,
      improvementType: "U",
      improvementNumber: 34,
      typicalSaving: 383,
      indicativeCost: "£3,500 - £5,500",
      energyRatingAfter: 93,
      environmentalRatingAfter: 94,
    },
  ],
  "2041-1785-8070-7006-5925": null,
  "9248-9925-7330-1627-9930": null,
  "8401-7039-6529-6723-9906": null,
};

export function checkMeasuresGolden(postcode, certificates) {
  for (const cert of certificates) {
    if (!(cert.certificateNumber in MEASURES_GOLDEN)) continue;
    const expected = MEASURES_GOLDEN[cert.certificateNumber];
    const filed = cert.suggestedImprovements ?? null;
    if (expected === null) {
      if (filed !== null)
        throw new Error(
          `${postcode}: certificate ${cert.certificateNumber} publishes no suggested improvements but filed ${filed.length} — the no-measures state must file null`,
        );
      continue;
    }
    const comparable = (filed ?? []).map((step) => ({
      sequence: step.sequence,
      improvementType: step.improvementType,
      improvementNumber: step.improvementNumber,
      typicalSaving: step.typicalSaving,
      indicativeCost: step.indicativeCost,
      energyRatingAfter: step.energyRatingAfter,
      environmentalRatingAfter: step.environmentalRatingAfter,
    }));
    if (canonicalStringify(comparable) !== canonicalStringify(expected))
      throw new Error(
        `${postcode}: golden check failed for certificate ${cert.certificateNumber} — expected suggested improvements ${JSON.stringify(expected)}, found ${JSON.stringify(comparable)}`,
      );
  }
}

// The construction goldens (M6.26, D48), per certificate
// number: the filed descriptions exactly as the register
// records them — Birkdale's new-build SAP set with its
// U-values as text, Exeter's pair disagreeing (the 2013
// SAP transmittance set against the 2023 RdSAP words,
// windows not recorded on the 2023 certificate), and
// Minerva Flat 4's "(other premises above/below)" pair
// with the register's own ampersand in "Boiler& underfloor,
// mains gas". No rating files beside any description: the
// filed shape is descriptions only, so a filed rating
// number anywhere in a construction group fails the shape
// these goldens pin by deep equality.
const CONSTRUCTION_GOLDEN = {
  "2490-1633-0432-1002-3023": {
    walls: ["Average thermal transmittance 0.27 W/m²K"],
    roofs: ["Average thermal transmittance 0.11 W/m²K"],
    floors: ["Average thermal transmittance 0.15 W/m²K"],
    windows: "High performance glazing",
    lighting: "Low energy lighting in all fixed outlets",
    mainHeating: ["Boiler and radiators, mains gas"],
    hotWater: "From main system, waste water heat recovery",
  },
  "2041-1785-8070-7006-5925": {
    walls: ["Cavity wall, as built, insulated (assumed)"],
    roofs: ["(another dwelling above)"],
    floors: ["Solid, insulated (assumed)"],
    windows: null,
    lighting: "Low energy lighting in all fixed outlets",
    mainHeating: ["Community scheme"],
    hotWater: "Community scheme",
  },
  "9248-9925-7330-1627-9930": {
    walls: ["Average thermal transmittance 0.28 W/m²K"],
    roofs: ["Average thermal transmittance 0.2 W/m²K"],
    floors: ["Average thermal transmittance 0.21 W/m²K"],
    windows: "Fully double glazed",
    lighting: "Low energy lighting in all fixed outlets",
    mainHeating: ["Community scheme"],
    hotWater: "Community scheme with CHP",
  },
  "8401-7039-6529-6723-9906": {
    walls: ["Average thermal transmittance 0.18 W/m²K"],
    roofs: ["(other premises above)"],
    floors: ["(other premises below)"],
    windows: "High performance glazing",
    lighting: "Low energy lighting in all fixed outlets",
    mainHeating: ["Boiler& underfloor, mains gas"],
    hotWater: "From main system",
  },
};

export function checkConstructionGolden(postcode, certificates) {
  for (const cert of certificates) {
    if (!(cert.certificateNumber in CONSTRUCTION_GOLDEN)) continue;
    const expected = CONSTRUCTION_GOLDEN[cert.certificateNumber];
    if (canonicalStringify(cert.construction ?? null) !== canonicalStringify(expected))
      throw new Error(
        `${postcode}: golden check failed for certificate ${cert.certificateNumber} — expected construction ${JSON.stringify(expected)}, found ${JSON.stringify(cert.construction ?? null)}`,
      );
  }
}

function checkGolden(postcode, certificates) {
  const golden = GOLDEN[postcode];
  if (!golden) return;
  checkMeasuresGolden(postcode, certificates);
  checkConstructionGolden(postcode, certificates);
  const atAddress = certificates.filter((c) => c.addressLine1 === golden.address);
  const areas = atAddress.map((c) => c.totalFloorArea).sort((a, b) => a - b);
  const expected = [...golden.floorAreas].sort((a, b) => a - b);
  if (
    JSON.stringify(areas) !== JSON.stringify(expected) ||
    atAddress.some((c) => c.band !== golden.band)
  )
    throw new Error(
      `${postcode}: golden check failed for ${golden.address} — expected floor areas ${expected} at band ${golden.band}, found ${JSON.stringify(atAddress.map((c) => [c.totalFloorArea, c.band]))}`,
    );
  // The modelled cost totals are golden too (M6.14): a
  // certificate at a golden address that files no costs, or
  // different totals, fails the load loudly rather than
  // quietly serving a section with its cost line missing.
  for (const side of ["Current", "Potential"]) {
    const totals = atAddress.map((c) => annualCost(c, side)).sort((a, b) => (a ?? -1) - (b ?? -1));
    const expectedTotals = [...golden[`cost${side}`]].sort((a, b) => a - b);
    if (JSON.stringify(totals) !== JSON.stringify(expectedTotals))
      throw new Error(
        `${postcode}: golden check failed for ${golden.address} — expected annual ${side.toLowerCase()} energy costs ${JSON.stringify(expectedTotals)}, found ${JSON.stringify(totals)}`,
      );
  }
}

async function main() {
  const startedAt = Date.now();
  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  // BUG-368: resume from the last staged postcode instead of
  // re-fetching the register; with no checkpoint this is a
  // fresh start.
  const restart = args.includes("--restart");
  const fileIdx = args.indexOf("--file");
  const fileDir = fileIdx >= 0 ? args[fileIdx + 1] : null;
  const postcodes = args
    .filter((a, i) => !a.startsWith("--") && i !== fileIdx + 1)
    .map((pc) => pc.trim().toUpperCase());
  if (postcodes.length === 0)
    throw new Error('name at least one postcode, e.g. load-epc -- "CM3 2JT"');

  const token = process.env.EPC_API_TOKEN;
  if (!fileDir && !token) throw new Error("EPC_API_TOKEN is not set (see .env.example, Key K9)");
  const fixture = fileDir
    ? JSON.parse(await readFile(join(fileDir, "fixture.json"), "utf8"))
    : null;

  // BUG-265: one logger for the run — a count line per
  // postcode, with the genuine total and percentage.
  const progress = createProgressLogger({ name: "load-epc" });
  const answers = new Map();
  const skippedByPostcode = new Map();
  // BUG-368: a filing run stages each postcode's answer as
  // it is fetched, so a kill resumes instead of restarting.
  // Verify-only never opens the database (as before).
  let filer = null;
  if (!verifyOnly) {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is not set (see .env.example, Key K6)");
    filer = await beginFiling(progress, { restart });
  }
  // The resume edition is the run's date (see beginFiling).
  const edition = new Date().toISOString().slice(0, 10);
  try {
    if (filer) {
      const prep = await filer.prepareResume(edition, postcodes.length);
      if (prep.resumed) {
        for (const staged of filer.stagedAnswers()) {
          if (!postcodes.includes(staged.postcode)) continue;
          answers.set(staged.postcode, staged.answer);
          skippedByPostcode.set(staged.postcode, staged.skipped);
        }
      }
    }
    for (const [i, pc] of postcodes.entries()) {
      if (answers.has(pc)) {
        // Resumed: the staged answer stands, golden-checked
        // at load — the register is not fetched again.
        progress.count({
          label: "postcodes",
          done: i + 1,
          total: postcodes.length,
          unit: "postcodes",
          extra: `${pc}: ${formatCount(answers.get(pc).certificateCount)} certificates (resumed)`,
        });
        continue;
      }
      const { answer, skipped } = await fetchPostcodeAnswer({
        fixture,
        fileDir,
        token,
        pc,
        progress,
      });
      answers.set(pc, answer);
      skippedByPostcode.set(pc, skipped);
      if (filer) await filer.stageAnswer(pc, answer, skipped);
      progress.count({
        label: "postcodes",
        done: i + 1,
        total: postcodes.length,
        unit: "postcodes",
        extra: `${pc}: ${formatCount(answer.certificateCount)} certificates`,
      });
    }
  } catch (err) {
    progress.failed({
      stage: "fetch",
      filed: answers.size,
      total: postcodes.length,
      error: err,
      resume: filer
        ? filer.resumeNote()
        : "re-run from scratch (nothing is filed until the filing step)",
    });
    if (filer) await filer.abortFiling();
    throw err;
  }

  const summary = () =>
    `load-epc · ${postcodes
      .map(
        (pc) =>
          `${pc} ${formatCount(answers.get(pc).certificateCount)} certificates${
            skippedByPostcode.get(pc)
              ? ` (${formatCount(skippedByPostcode.get(pc))} withdrawn on the register, skipped)`
              : ""
          }`,
      )
      .join(" · ")}`;
  if (verifyOnly) {
    console.log(
      `${summary()} · golden homes OK (verify only, nothing filed) · ${Math.round((Date.now() - startedAt) / 1000)}s`,
    );
    return;
  }

  const activeFiler = filer;
  filer = null;
  try {
    await activeFiler.finishFiling(postcodes, answers);
  } catch (error) {
    // finishFiling already reported the failure line.
    throw error;
  }
  console.log(`${summary()} · golden homes OK · ${Math.round((Date.now() - startedAt) / 1000)}s`);
}

// Run only when invoked as the loader script — the unit
// tests import the golden checks above without loading
// anything (the load-imd pattern).
const invokedAsScript =
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedAsScript) {
  main().catch((error) => {
    // BUG-412: a gate refusal is not a failure — its own
    // line (no "FAILED") and its own exit code, so the
    // progress watch does not count it toward the resume
    // guard.
    if (isDiskGateRefusal(error)) {
      console.error(`load-epc disk gate refused: ${error.message}`);
      process.exitCode = DISK_GATE_REFUSAL_EXIT_CODE;
      return;
    }
    console.error(`load-epc FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
