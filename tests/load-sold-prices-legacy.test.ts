import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resumableFullLines, runLegacy, runUpdate } from "../loaders/load-sold-prices.mjs";
import { createProgressLogger } from "../loaders/progress.mjs";
import { dropRetained } from "../loaders/retain-swap.mjs";

// Guards the sold-prices loader's LEGACY per-postcode mode
// and monthly UPDATE mode (BUG-368, second half): the legacy
// mode stages the target postcodes' sales as the full file
// streams past, checkpoints the staged chunks, and resumes a
// killed run mid-stream instead of re-reading the file; the
// update mode's single-transaction merge IS its resume (a
// kill rolls back, the re-run applies exactly once, and a
// re-run after success is a gate noop). Driven against an
// in-memory fake of the pg client that pattern-matches the
// loader's fixed SQL shapes — the live proof against a real
// database runs in CI.

const fixtureDir = join(process.cwd(), "tests", "fixtures", "land-registry");
const fullLines = readFileSync(join(fixtureDir, "pp-complete.csv"), "utf8").split(/\r?\n/);
const updateLines = readFileSync(join(fixtureDir, "pp-monthly-update.csv"), "utf8").split(/\r?\n/);
const EXPECTED_BYTES = statSync(join(fixtureDir, "pp-complete.csv")).size;
const TARGETS = new Set(["CM3 2JT", "E16 1GN"]);
const EDITION = "2026-11-12";
// The update file's two rows, both CM3 2JT: one deletion and
// one correction — both guids are in the full file, so the
// merge matches 2 and upserts 1 (40 staged − 2 + 1 = 39).
// toRecord strips the braces, so the ids here are bare.
const DELETE_GUID = "237B17FE-C04F-22AC-E063-4804A8C0EA3A";
const UPSERT_GUID = "237B17FE-C050-22AC-E063-4804A8C0EA3A";

const COLUMNS = [
  "transaction_id",
  "postcode",
  "price",
  "sale_date",
  "property_type",
  "new_build",
  "tenure",
  "paon",
  "saon",
  "street",
  "locality",
  "town",
  "county",
  "ppd_category",
  "record_status",
  "source_name",
  "source_date",
] as const;

type Row = Record<string, unknown> & { seq?: number };

function valuesToRow(values: unknown[]): Row {
  const row: Row = {};
  COLUMNS.forEach((column, i) => {
    row[column] = values[i] ?? null;
  });
  return row;
}

// An in-memory stand-in for the loader's pg client, in the
// national test's shape: BEGIN snapshots the live register
// and the stage; ROLLBACK restores them — the
// swap-atomicity pins lean on exactly that.
class FakeClient {
  stage: Row[] | null = null;
  live: Row[] = [];
  items: Row[] = [];
  checkpoints = new Map<string, Record<string, unknown>>();
  // The retain helper's stand-ins: the dated copies and
  // the held-copies registry.
  retained = new Map<string, Row[]>();
  registry: Row[] = [];
  stageInserts = 0;
  failAfterStageInserts: number | null = null;
  failNextLiveInsert = false;
  #snapshot: {
    live: Row[];
    stage: Row[] | null;
    checkpoints: Map<string, Record<string, unknown>>;
  } | null = null;

  armFailNextLiveInsert() {
    this.failNextLiveInsert = true;
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount?: number }> {
    const sql = text.replace(/\s+/g, " ").trim();
    if (sql === "BEGIN") {
      this.#snapshot = {
        live: structuredClone(this.live),
        stage: this.stage === null ? null : structuredClone(this.stage),
        checkpoints: new Map(
          [...this.checkpoints.entries()].map(([k, v]) => [k, structuredClone(v)]),
        ),
      };
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      this.#snapshot = null;
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      if (this.#snapshot) {
        this.live = this.#snapshot.live;
        this.stage = this.#snapshot.stage;
        this.checkpoints = this.#snapshot.checkpoints;
      }
      this.#snapshot = null;
      return { rows: [] };
    }
    // BUG-413: prepare() checks the staging table exists
    // (to_regclass) before touching it. The fake models the
    // table's existence with this.stage (null = absent).
    if (sql === "SELECT to_regclass($1) AS oid") {
      return { rows: [{ oid: this.stage === null ? null : 12345 }] };
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS sold_prices_legacy_stage")) {
      if (this.stage === null) this.stage = [];
      return { rows: [] };
    }
    if (sql.startsWith("TRUNCATE sold_prices_legacy_stage")) {
      this.stage = [];
      return { rows: [] };
    }
    if (sql.startsWith("DROP TABLE IF EXISTS sold_prices_legacy_stage")) {
      this.stage = null;
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO loader_checkpoint")) {
      this.checkpoints.set(params[0] as string, {
        loader: params[0],
        edition: params[1],
        expected: params[2],
        next_start_index: params[3],
        read_count: params[4],
        filed_count: params[5],
        state: JSON.parse(params[6] as string),
      });
      return { rows: [] };
    }
    if (
      sql.startsWith("SELECT loader, edition, expected, next_start_index") &&
      sql.includes("FROM loader_checkpoint")
    ) {
      const row = this.checkpoints.get(params[0] as string);
      return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("DELETE FROM loader_checkpoint")) {
      const had = this.checkpoints.delete(params[0] as string);
      return { rows: [], rowCount: had ? 1 : 0 };
    }
    if (sql.startsWith("SELECT count(*)::int AS n, coalesce(sum(seq)")) {
      const rows = this.stage as Row[];
      return {
        rows: [
          {
            n: rows.length,
            s: rows.reduce((a, r) => a + (r.seq ?? 0), 0),
            m: rows.reduce((a, r) => Math.max(a, r.seq ?? 0), 0),
          },
        ] as Row[],
      };
    }
    if (sql.startsWith("SELECT coalesce(max(seq), -1) + 1 AS next FROM sold_prices_legacy_stage")) {
      const seqs = (this.stage as Row[])
        .map((r) => r.seq)
        .filter((s): s is number => typeof s === "number");
      return { rows: [{ next: seqs.length === 0 ? 0 : Math.max(...seqs) + 1 }] as Row[] };
    }
    if (sql.startsWith("DELETE FROM sold_prices_legacy_stage WHERE seq >=")) {
      const before = (this.stage as Row[]).length;
      this.stage = (this.stage as Row[]).filter((r) => (r.seq ?? 0) < (params[0] as number));
      return { rows: [], rowCount: before - (this.stage as Row[]).length };
    }
    if (sql.startsWith("DELETE FROM sold_prices_legacy_stage a USING")) {
      const stage = this.stage as Row[];
      const best = new Map<unknown, number>();
      for (const row of stage) {
        const seq = row.seq ?? 0;
        if (seq > (best.get(row.transaction_id) ?? -1)) best.set(row.transaction_id, seq);
      }
      const before = stage.length;
      this.stage = stage.filter((row) => (row.seq ?? 0) === best.get(row.transaction_id));
      return { rows: [], rowCount: before - this.stage.length };
    }
    if (sql.startsWith("DELETE FROM sold_prices_legacy_stage WHERE transaction_id = ANY")) {
      const guids = new Set(params[0] as string[]);
      this.stage = (this.stage as Row[]).filter((r) => !guids.has(r.transaction_id as string));
      return { rows: [] };
    }
    if (sql === "DELETE FROM sold_prices_legacy_stage") {
      const n = (this.stage as Row[]).length;
      this.stage = [];
      return { rows: [], rowCount: n };
    }
    if (sql.startsWith("INSERT INTO sold_prices_legacy_stage")) {
      this.stageInserts += 1;
      if (this.failAfterStageInserts !== null && this.stageInserts > this.failAfterStageInserts)
        throw new Error("simulated kill: the database connection dropped mid-insert");
      // The stage's seq is NOT NULL with no default (BUG-379):
      // every insert must carry it — the intake's takeSeq
      // insert and the merge's upsert both carry the seq
      // first (18 params a row). A 17-param insert is the
      // unfixed merge, and real Postgres refuses it with
      // the not-null error this branch reproduces.
      const width = sql.includes("(seq, transaction_id") ? COLUMNS.length + 1 : COLUMNS.length;
      if (width === COLUMNS.length)
        throw new Error(
          'null value in column "seq" of relation "sold_prices_legacy_stage" violates not-null constraint',
        );
      for (let at = 0; at < params.length; at += width) {
        const values = params.slice(at, at + width);
        const row =
          width === COLUMNS.length + 1 ? valuesToRow(values.slice(1)) : valuesToRow(values);
        if (width === COLUMNS.length + 1) row.seq = values[0] as number;
        (this.stage as Row[]).push(row);
      }
      return { rows: [] };
    }
    if (sql.includes("FROM sold_prices_legacy_stage") && sql.includes("regexp_replace")) {
      const areas = new Set(params[0] as string[]);
      const n = (this.stage as Row[]).filter((r) =>
        areas.has(/^[A-Z]+/.exec((r.postcode as string).split(" ")[0])?.[0] ?? ""),
      ).length;
      return { rows: [{ n }] as Row[] };
    }
    if (
      sql.startsWith(
        "SELECT count(*)::int AS n FROM sold_prices_legacy_stage WHERE transaction_id = ANY",
      )
    ) {
      const guids = new Set(params[0] as string[]);
      const n = (this.stage as Row[]).filter((r) => guids.has(r.transaction_id as string)).length;
      return { rows: [{ n }] as Row[] };
    }
    if (sql.startsWith("SELECT count(*)::int AS n FROM sold_prices_legacy_stage")) {
      return { rows: [{ n: (this.stage as Row[]).length }] as Row[] };
    }
    if (sql.startsWith("SELECT max(sale_date)::text AS newest FROM sold_prices_legacy_stage")) {
      const dates = (this.stage as Row[]).map((r) => r.sale_date as string).sort();
      return { rows: [{ newest: dates[dates.length - 1] ?? null }] as Row[] };
    }
    if (sql.includes("FROM sold_prices_legacy_stage WHERE postcode = $1")) {
      const rows = (this.stage as Row[])
        .filter((r) => r.postcode === params[0])
        .sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
      return { rows: rows.map((r) => ({ ...r })) };
    }
    if (sql.startsWith("DELETE FROM price_paid WHERE postcode = $1")) {
      this.live = this.live.filter((r) => r.postcode !== params[0]);
      return { rows: [] };
    }
    if (sql.startsWith("DELETE FROM price_paid WHERE transaction_id = ANY")) {
      const guids = new Set(params[0] as string[]);
      this.live = this.live.filter((r) => !guids.has(r.transaction_id as string));
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO price_paid")) {
      if (this.failNextLiveInsert) {
        this.failNextLiveInsert = false;
        throw new Error("simulated kill: the database connection dropped mid-insert");
      }
      const width = COLUMNS.length;
      for (let at = 0; at < params.length; at += width) {
        this.live.push(valuesToRow(params.slice(at, at + width)));
      }
      return { rows: [] };
    }
    if (sql.includes("FROM price_paid WHERE postcode = $1")) {
      const rows = this.live
        .filter((r) => r.postcode === params[0])
        .map((r) => ({
          transactionId: r.transaction_id,
          price: r.price,
          saleDate: r.sale_date,
          paon: r.paon,
          street: r.street,
        }));
      return { rows: rows as Row[] };
    }
    if (sql.startsWith("SELECT max(source_date)::text AS edition FROM loader_run_items")) {
      const editions = this.items
        .filter((i) => i.item === "load-sold-prices" && i.status === "succeeded" && i.source_date)
        .map((i) => i.source_date as string)
        .sort();
      return { rows: [{ edition: editions[editions.length - 1] ?? null }] as Row[] };
    }
    // BUG-412: the disk gate measures the stage with
    // pg_total_relation_size, and clearStaging TRUNCATEs the
    // stage instead of DELETEing it - the fake must answer both.
    if (/pg_total_relation_size/.test(sql)) {
      // The disk gate reads `bytes`; the retain helper
      // reads `n` — both name the same size, for the
      // table the caller names.
      const table = params[0] as string;
      const count =
        table === "sold_prices_legacy_stage"
          ? (this.stage ?? []).length
          : table === "price_paid"
            ? this.live.length
            : (this.retained.get(table) ?? []).length;
      return { rows: [{ bytes: count * 1024, n: count * 1024 }] };
    }
    // The retain helper (the safety build): the live
    // table's tablespace, the held-copies registry, the
    // dated copy itself, and the hold's clearing.
    if (sql.includes("FROM pg_class c LEFT JOIN pg_tablespace")) {
      return { rows: [{ tablespace: null, location: null }] };
    }
    if (
      sql.startsWith(
        "SELECT live_table, retained_name, kind, edition, landed, created_at FROM retained_tables",
      )
    ) {
      const held = this.registry.filter((r) => r.status === "held");
      const rows = sql.includes("AND live_table = $1")
        ? held.filter((r) => r.live_table === params[0])
        : held;
      return { rows: structuredClone(rows) };
    }
    if (sql.startsWith("CREATE TABLE ") && sql.includes(" AS SELECT * FROM price_paid")) {
      const name = sql.slice("CREATE TABLE ".length, sql.indexOf(" AS SELECT"));
      const where = /WHERE (\w+) = ANY\(\$1\)/.exec(sql);
      const rows = where
        ? this.live.filter((r) => (params[0] as unknown[]).includes(r[where[1]]))
        : structuredClone(this.live);
      this.retained.set(name, rows);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT count(*)::bigint AS n FROM ")) {
      const name = sql.slice("SELECT count(*)::bigint AS n FROM ".length);
      return { rows: [{ n: (this.retained.get(name) ?? []).length }] };
    }
    if (sql.startsWith("INSERT INTO retained_tables")) {
      const [live_table, retained_name, kind, key_column, key_values, edition, reason] = params as [
        string,
        string,
        string,
        string | null,
        string[] | null,
        string | null,
        string,
      ];
      this.registry.push({
        live_table,
        retained_name,
        kind,
        key_column,
        key_values,
        edition,
        reason,
        landed: false,
        status: "held",
        created_at: new Date(),
        cleared_at: null,
        cleared_by: null,
      });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE retained_tables SET landed = true")) {
      const row = this.registry.find((r) => r.retained_name === params[0] && r.status === "held");
      if (!row) return { rows: [], rowCount: 0 };
      row.landed = true;
      return { rows: [], rowCount: 1 };
    }
    if (
      sql.startsWith(
        "SELECT live_table, retained_name, kind, key_column, key_values, edition, landed, status FROM retained_tables WHERE retained_name = $1",
      )
    ) {
      const row = this.registry.find((r) => r.retained_name === params[0]);
      return { rows: row ? [structuredClone(row)] : [] };
    }
    if (sql.includes("FROM retained_tables ORDER BY created_at DESC")) {
      return { rows: structuredClone(this.registry).reverse() };
    }
    if (sql.startsWith("DROP TABLE IF EXISTS price_paid_retained_")) {
      this.retained.delete(sql.slice("DROP TABLE IF EXISTS ".length));
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE retained_tables") && sql.includes("SET status = $3")) {
      const row = this.registry.find((r) => r.retained_name === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = params[2];
      row.cleared_at = new Date();
      row.cleared_by = params[1];
      return { rows: [], rowCount: 1 };
    }
    // BUG-177: the monthly update refreshes the district
    // summaries at the end (the read's fast path). The
    // fake answers the two statements the refresh
    // issues — the CREATE and the one-statement
    // recompute — with an empty filing.
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS district_summaries")) {
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO district_summaries")) {
      return { rows: [{ upserted: 0, removed: 0 }] };
    }
    throw new Error(`FakeClient: unhandled SQL: ${sql}`);
  }
}

async function runLegacyLoad(
  fake: FakeClient,
  {
    restart = false,
    resumeEdition = EDITION,
    lines = null as string[] | null,
  }: { restart?: boolean; resumeEdition?: string | null; lines?: string[] | null } = {},
) {
  const captured: string[] = lines ?? [];
  const progress = createProgressLogger({
    name: "load-sold-prices",
    log: (line: string) => captured.push(line),
  });
  const result = await runLegacy(fake as never, {
    fullLines,
    updateLines,
    targets: TARGETS,
    edition: EDITION,
    resumeEdition,
    expectedFullBytes: EXPECTED_BYTES,
    progress,
    restart,
  });
  return { result, lines: captured };
}

describe("legacy load resume (BUG-368)", () => {
  it("kill mid-filing resumes past the merge and files every postcode exactly once", async () => {
    const fake = new FakeClient();
    // Kill on the filing's first live insert: the intake,
    // dedupe and merge all stand checkpointed, the filing
    // transaction rolls back, and nothing is filed.
    const killLines: string[] = [];
    fake.armFailNextLiveInsert();
    await expect(runLegacyLoad(fake, { lines: killLines })).rejects.toThrow(/simulated kill/);
    expect(fake.live.length).toBe(0);
    expect(fake.stage?.length).toBe(39);
    const cp = fake.checkpoints.get("load-sold-prices-legacy");
    expect(cp?.next_start_index).toBe(40);
    expect(cp?.filed_count).toBe(39);
    expect((cp?.state as { phase: string }).phase).toBe("merged");
    expect(killLines.some((l) => /checkpoint 40 lines · staged 39 · resume from 40/.test(l))).toBe(
      true,
    );

    const { result, lines } = await runLegacyLoad(fake);
    expect(result.total).toBe(39);
    expect(
      lines.some((l) =>
        /resuming from checkpoint · 39 rows staged · edition 2026-11-12 · resume from 40/.test(l),
      ),
    ).toBe(true);
    // Every postcode filed once: 30 CM3 2JT sales (31 − the
    // deleted guid − the replaced guid + its correction)
    // and 9 E16 1GN sales, no duplicate transaction id.
    const cm = fake.live.filter((r) => r.postcode === "CM3 2JT");
    const e16 = fake.live.filter((r) => r.postcode === "E16 1GN");
    expect(cm.length).toBe(30);
    expect(e16.length).toBe(9);
    const ids = fake.live.map((r) => r.transaction_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain(DELETE_GUID);
    expect(ids).toContain(UPSERT_GUID);
    expect(fake.live.find((r) => r.transaction_id === UPSERT_GUID)?.price).toBe(651440);
    // The golden home filed with its sale.
    const home = cm.find((r) => r.paon === "19" && r.street === "BIRKDALE RISE");
    expect(home?.price).toBe(588995);
    expect(home?.sale_date).toBe("2023-06-15");
    // The filing cleared staging and the checkpoint together.
    expect(fake.stage?.length).toBe(0);
    expect(fake.checkpoints.get("load-sold-prices-legacy")).toBeUndefined();
    // The retain (the safety build): the killed run's
    // copy stands unlanded — the resume clears it itself
    // and takes a fresh one, which lands with the filing.
    // The registry keeps the superseded copy as history.
    expect(result.retainedName).toMatch(/^price_paid_retained_\d{8}_\d{6}_[0-9a-f]{4}$/);
    const held = fake.registry.filter((r) => r.status === "held");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      live_table: "price_paid",
      retained_name: result.retainedName,
      kind: "rows",
      key_column: "postcode",
      landed: true,
      status: "held",
    });
    expect(new Set(held[0].key_values as string[])).toEqual(new Set(["CM3 2JT", "E16 1GN"]));
    expect(fake.registry.filter((r) => r.cleared_by === "retain-superseded")).toHaveLength(1);
    expect(result.logLine).toContain(`old register kept as ${result.retainedName} (0 rows)`);
  });

  it("kill mid-merge resumes and re-runs the merge idempotently", async () => {
    const fake = new FakeClient();
    // Kill on the merge's stage insert (the second stage
    // insert after the intake's one): the merge and its
    // checkpoint commit together, so the kill rolls the
    // stage back to the deduped set — the deletion half
    // never lands, and the checkpoint still says deduped.
    fake.failAfterStageInserts = 1;
    await expect(runLegacyLoad(fake)).rejects.toThrow(/simulated kill/);
    expect(fake.live.length).toBe(0);
    expect(fake.stage?.length).toBe(40);
    const cp = fake.checkpoints.get("load-sold-prices-legacy");
    expect((cp?.state as { phase: string }).phase).toBe("deduped");
    // The staged rows are the full file's own: both update
    // guids still present at their filed prices.
    expect(fake.stage?.find((r) => r.transaction_id === UPSERT_GUID)?.price).toBe(651439);
    expect(fake.stage?.find((r) => r.transaction_id === DELETE_GUID)?.price).toBe(153243);

    fake.failAfterStageInserts = null;
    const { result } = await runLegacyLoad(fake);
    expect(result.total).toBe(39);
    const cm = fake.live.filter((r) => r.postcode === "CM3 2JT");
    expect(cm.length).toBe(30);
    expect(fake.live.filter((r) => r.postcode === "E16 1GN").length).toBe(9);
    expect(fake.live.filter((r) => r.transaction_id === UPSERT_GUID).length).toBe(1);
    expect(fake.stage?.length).toBe(0);
    expect(fake.checkpoints.get("load-sold-prices-legacy")).toBeUndefined();
  });

  it("the update merge's upserts carry seqs past the staged max (BUG-379)", async () => {
    const fake = new FakeClient();
    // Kill on the filing's first live insert, as in the
    // first test: the intake, dedupe and merge all stand
    // checkpointed, so the staged set can be inspected —
    // and the merge's upsert is in it, not refused by the
    // stage's NOT NULL seq (the CI #371 failure: a
    // seq-less upsert is what real Postgres rejected).
    fake.armFailNextLiveInsert();
    await expect(runLegacyLoad(fake)).rejects.toThrow(/simulated kill/);
    expect(fake.stage?.length).toBe(39);
    const seqs = (fake.stage ?? []).map((r) => r.seq);
    expect(seqs.every((s) => typeof s === "number")).toBe(true);
    expect(new Set(seqs).size).toBe(seqs.length);
    // The intake staged seqs 0..39 and the dedupe removed
    // none, so the merge's upsert continues at 40.
    expect(fake.stage?.find((r) => r.transaction_id === UPSERT_GUID)?.seq).toBe(40);
  });

  it("an edition change discards the staged rows and files from zero", async () => {
    const fake = new FakeClient();
    fake.armFailNextLiveInsert();
    await expect(runLegacyLoad(fake)).rejects.toThrow(/simulated kill/);
    expect(fake.stage?.length).toBe(39);

    const lines: string[] = [];
    const { result } = await runLegacyLoad(fake, { resumeEdition: "2026-11-13", lines });
    expect(result.total).toBe(39);
    expect(
      lines.some((l) =>
        /discarding stale checkpoint · edition changed \(2026-11-12 → 2026-11-13\)/.test(l),
      ),
    ).toBe(true);
    expect(fake.live.filter((r) => r.postcode === "CM3 2JT").length).toBe(30);
    expect(fake.live.filter((r) => r.postcode === "E16 1GN").length).toBe(9);
    expect(fake.stage?.length).toBe(0);
    expect(fake.checkpoints.get("load-sold-prices-legacy")).toBeUndefined();
  });

  it("--restart discards the checkpoint and files from zero", async () => {
    const fake = new FakeClient();
    fake.armFailNextLiveInsert();
    await expect(runLegacyLoad(fake)).rejects.toThrow(/simulated kill/);
    expect(fake.stage?.length).toBe(39);

    const lines: string[] = [];
    const { result } = await runLegacyLoad(fake, { restart: true, lines });
    expect(result.total).toBe(39);
    expect(
      lines.some((l) =>
        /restart requested — discarding checkpoint and staging · starting from 0/.test(l),
      ),
    ).toBe(true);
    expect(fake.live.filter((r) => r.postcode === "CM3 2JT").length).toBe(30);
    expect(fake.live.filter((r) => r.postcode === "E16 1GN").length).toBe(9);
    expect(fake.stage?.length).toBe(0);
    expect(fake.checkpoints.get("load-sold-prices-legacy")).toBeUndefined();
  });

  it("a run with no edition to key on stages without a checkpoint and drops the stage", async () => {
    const fake = new FakeClient();
    const { result } = await runLegacyLoad(fake, { resumeEdition: null });
    expect(result.total).toBe(39);
    expect(fake.live.length).toBe(39);
    // No checkpoint was ever written, and the stage table
    // is dropped at the end instead of cleared.
    expect(fake.checkpoints.size).toBe(0);
    expect(fake.stage).toBeNull();
  });
});

describe("monthly update (BUG-368 — no-checkpoint resume)", () => {
  async function seededFake(): Promise<FakeClient> {
    const fake = new FakeClient();
    const { result } = await runLegacyLoad(fake);
    expect(fake.live.length).toBe(39);
    // The legacy load retains the old rows; the person
    // clears the hold once the new rows have proved good
    // — the monthly update runs after that, never against
    // a standing hold.
    if (result.retainedName) {
      await dropRetained(fake as never, result.retainedName, { clearedBy: "test" });
    }
    return fake;
  }

  it("kill mid-merge rolls back and the re-run applies exactly once", async () => {
    const fake = await seededFake();
    // Kill on the merge's live insert: the delete half is
    // inside the same transaction, so the rollback restores
    // the register whole.
    fake.armFailNextLiveInsert();
    await expect(
      runUpdate(fake as never, {
        updateLines,
        edition: "2026-12-01",
        progress: createProgressLogger({ name: "load-sold-prices", log: () => {} }),
      }),
    ).rejects.toThrow(/simulated kill/);
    expect(fake.live.length).toBe(39);
    expect(fake.live.filter((r) => r.transaction_id === UPSERT_GUID).length).toBe(1);

    const result = await runUpdate(fake as never, {
      updateLines,
      edition: "2026-12-01",
      progress: createProgressLogger({ name: "load-sold-prices", log: () => {} }),
    });
    expect(result.applied).toBe(1);
    expect(result.deleted).toBe(1);
    expect(fake.live.length).toBe(39);
    expect(fake.live.filter((r) => r.transaction_id === UPSERT_GUID).length).toBe(1);
    expect(fake.live.filter((r) => r.transaction_id === DELETE_GUID).length).toBe(0);
    expect(fake.live.find((r) => r.transaction_id === UPSERT_GUID)?.price).toBe(651440);
  });

  it("re-run after success is a gate noop", async () => {
    const fake = await seededFake();
    fake.items.push({
      item: "load-sold-prices",
      status: "succeeded",
      source_date: "2026-12-01",
    });
    const before = structuredClone(fake.live);
    const result = await runUpdate(fake as never, {
      updateLines,
      edition: "2026-12-01",
      progress: createProgressLogger({ name: "load-sold-prices", log: () => {} }),
    });
    expect(result.noop).toBe(true);
    expect(result.applied).toBe(0);
    expect(fake.live).toEqual(before);
  });

  it("an older edition is refused by the gate", async () => {
    const fake = await seededFake();
    fake.items.push({
      item: "load-sold-prices",
      status: "succeeded",
      source_date: "2026-12-01",
    });
    const before = structuredClone(fake.live);
    await expect(
      runUpdate(fake as never, {
        updateLines,
        edition: "2026-11-01",
        progress: createProgressLogger({ name: "load-sold-prices", log: () => {} }),
      }),
    ).rejects.toThrow(/older than the last applied edition/);
    expect(fake.live).toEqual(before);
  });
});

describe("no-sale postcode (BUG-383)", () => {
  it("a postcode with no sales in the file files nothing and succeeds", async () => {
    // The seed's neither-source witness (scripts/seed-golden.mjs):
    // the golden pass files CM3 2JT / E16 1GN and clears the
    // stage, then the CM0 7AA pass runs over the same dir —
    // the fixture holds no CM0 rows, so the stage is empty.
    // Before the fix the pass refused with "the full file filed
    // no sales — nothing to swap in" and the Playwright job's
    // seed never started the webServer (CI #373). A fully-read,
    // fully-reconciled intake that staged nothing is a
    // legitimate empty result, not a broken register.
    const fake = new FakeClient();
    const run = async (targets: Set<string>, lines: string[]) =>
      runLegacy(fake as never, {
        fullLines,
        updateLines,
        targets,
        edition: null,
        resumeEdition: `size-${EXPECTED_BYTES}`,
        expectedFullBytes: EXPECTED_BYTES,
        progress: createProgressLogger({
          name: "load-sold-prices",
          log: (line: string) => lines.push(line),
        }),
      });
    const goldenLines: string[] = [];
    const golden = await run(TARGETS, goldenLines);
    expect(golden.total).toBe(39);
    expect(fake.live.length).toBe(39);
    expect(fake.stage?.length).toBe(0);
    expect(fake.checkpoints.get("load-sold-prices-legacy")).toBeUndefined();
    // The first load's hold is cleared before the second
    // load runs — the person drops a proved copy, the
    // next load does not trip over it.
    if (golden.retainedName) {
      await dropRetained(fake as never, golden.retainedName, { clearedBy: "test" });
    }

    const cm0Lines: string[] = [];
    const result = await run(new Set(["CM0 7AA"]), cm0Lines);
    expect(result.total).toBe(0);
    // The old in-memory legacy path's fallback edition for an
    // empty set: the newest sale date cannot be read from an
    // empty stage, so the edition is the earliest date.
    expect(result.edition).toBe("1970-01-01");
    // Nothing filed for CM0 7AA, and the golden rows stand.
    expect(fake.live.length).toBe(39);
    expect(fake.live.filter((r) => r.postcode === "CM0 7AA").length).toBe(0);
    // The filing cleared staging and the checkpoint together.
    expect(fake.stage?.length).toBe(0);
    expect(fake.checkpoints.get("load-sold-prices-legacy")).toBeUndefined();
    expect(result.logLine).toContain("CM0 7AA 0 sales");
  });
});

describe("resumable full-file download (BUG-437)", () => {
  // The live Price Paid download truncates mid-file, so the
  // line source must resume from the byte offset delivered
  // (HTTP Range) instead of failing the postcode on the
  // BUG-188 guard. These tests drive the resumable line
  // source against mocked byte streams cut short on demand;
  // the live Range support itself was verified against the
  // real host on 8 Dec 2026 (206 with the exact bytes).
  const fullText = readFileSync(join(fixtureDir, "pp-complete.csv"));
  const fullTextLines = fullText
    .toString("utf8")
    .split(/\r?\n/)
    .filter((l) => l !== "");

  async function* chunked(buffer: Buffer, size: number): AsyncGenerator<Buffer> {
    for (let at = 0; at < buffer.length; at += size)
      yield buffer.subarray(at, Math.min(at + size, buffer.length));
  }

  function mockResponse(body: Buffer, chunkSize = 997) {
    return { status: 200, body: chunked(body, chunkSize) };
  }

  async function collect(lines: AsyncIterable<string>): Promise<string[]> {
    const out: string[] = [];
    for await (const line of lines) out.push(line);
    return out;
  }

  it("yields the full file unchanged when the download completes, and never ranges", async () => {
    let ranged = 0;
    const lines = await collect(
      resumableFullLines({
        firstResponse: mockResponse(fullText) as never,
        fetchRange: () => {
          ranged += 1;
          throw new Error("must not range on a complete download");
        },
        expectedFullBytes: fullText.length,
      }),
    );
    expect(lines).toEqual(fullTextLines);
    expect(ranged).toBe(0);
  });

  it("yields lines as readline would — CR stripped, empty lines kept, final unterminated line yielded", async () => {
    const text = Buffer.from("alpha\r\n\nbeta\ngamma", "utf8");
    const lines = await collect(
      resumableFullLines({
        firstResponse: mockResponse(text, 3) as never,
        fetchRange: () => {
          throw new Error("must not range");
        },
        expectedFullBytes: text.length,
      }),
    );
    expect(lines).toEqual(["alpha", "", "beta", "gamma"]);
  });

  it("resumes a download truncated mid-line from the delivered offset and completes the file", async () => {
    // Cut three bytes past a newline, inside a record.
    const cut = fullText.indexOf(0x0a, 3000) + 3;
    const rangeStarts: number[] = [];
    const resumed: { attempt: number; delivered: number; expected: number }[] = [];
    const lines = await collect(
      resumableFullLines({
        firstResponse: mockResponse(fullText.subarray(0, cut)) as never,
        fetchRange: async (start: number) => {
          rangeStarts.push(start);
          return mockResponse(fullText.subarray(start)) as never;
        },
        expectedFullBytes: fullText.length,
        resumeDelaysMs: [],
        onResume: (info: { attempt: number; delivered: number; expected: number }) =>
          resumed.push(info),
      }),
    );
    expect(lines).toEqual(fullTextLines);
    expect(rangeStarts).toEqual([cut]);
    expect(resumed).toEqual([{ attempt: 1, delivered: cut, expected: fullText.length }]);
  });

  it("stops when a resume delivers nothing new, and the BUG-188 guard still refuses the short file", async () => {
    const cut = fullText.indexOf(0x0a, 3000) + 3;
    const rangeStarts: number[] = [];
    const lines = resumableFullLines({
      firstResponse: mockResponse(fullText.subarray(0, cut)) as never,
      fetchRange: async (start: number) => {
        rangeStarts.push(start);
        // The resumed stream ends at the same byte again.
        return mockResponse(fullText.subarray(start, cut)) as never;
      },
      expectedFullBytes: fullText.length,
      resumeDelaysMs: [],
    });
    const fake = new FakeClient();
    await expect(
      runLegacy(fake as never, {
        fullLines: lines,
        updateLines,
        targets: TARGETS,
        edition: EDITION,
        resumeEdition: EDITION,
        expectedFullBytes: fullText.length,
        progress: createProgressLogger({ name: "load-sold-prices", log: () => {} }),
      }),
    ).rejects.toThrow(
      /the full file under-delivered.*refusing to file a partial register \(BUG-188\)/,
    );
    expect(fake.live).toEqual([]);
    expect(rangeStarts).toEqual([cut]);
  });

  it("gives up after the bounded resumes, and the BUG-188 guard still refuses the short file", async () => {
    const cut = 2000;
    const rangeStarts: number[] = [];
    const lines = resumableFullLines({
      firstResponse: mockResponse(fullText.subarray(0, cut)) as never,
      // Each resume adds 500 bytes and truncates again — the
      // file never completes.
      fetchRange: async (start: number) => {
        rangeStarts.push(start);
        return mockResponse(
          fullText.subarray(start, Math.min(start + 500, fullText.length)),
        ) as never;
      },
      expectedFullBytes: fullText.length,
      maxResumes: 2,
      resumeDelaysMs: [],
    });
    const fake = new FakeClient();
    await expect(
      runLegacy(fake as never, {
        fullLines: lines,
        updateLines,
        targets: TARGETS,
        edition: EDITION,
        resumeEdition: EDITION,
        expectedFullBytes: fullText.length,
        progress: createProgressLogger({ name: "load-sold-prices", log: () => {} }),
      }),
    ).rejects.toThrow(/under-delivered/);
    expect(fake.live).toEqual([]);
    expect(rangeStarts).toEqual([2000, 2500]);
  });
});
