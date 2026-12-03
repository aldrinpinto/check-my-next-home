import { describe, expect, it } from "vitest";
import { createProgressLogger } from "../loaders/progress.mjs";
import { createLoaderResume, validateCheckpoint } from "../loaders/loader-resume.mjs";
import {
  DISK_GATE_SAFETY_MARGIN_BYTES,
  DiskGateRefusal,
  evaluateDiskGate,
} from "../loaders/disk-gate.mjs";

// Resume support for the non-flood loaders (BUG-368), tested
// against a stateful in-memory stand-in for Postgres — the
// checkpoint table and one staging table as arrays, with just
// enough SQL understood for the resume flow. It lets the test
// stage partway, kill the run, resume it and clear the staging
// without a database server (the real-SQL proof is the
// local-db-spike rehearsal, run before the push).

type CheckpointRow = {
  loader: string;
  edition: string;
  expected: number | null;
  next_start_index: number;
  read_count: number;
  filed_count: number;
  state: Record<string, unknown>;
};

function createFakeClient() {
  let stage: number[] = [];
  const checkpoints = new Map<string, CheckpointRow>();
  const statements: string[] = [];
  // BUG-412: the staged bytes the gate's
  // pg_total_relation_size query answers with. Null means
  // "derive it": 1 KB per staged row. Tests pin it with
  // setRelationBytes to drive the gate's pass/refuse cases.
  let relationBytes: number | null = null;
  // BUG-412 follow-up: the live table's tablespace, as the
  // gate's pg_tablespace_location query answers it. The
  // fake's live tables sit in pg_default (location null)
  // unless a test moves one with setLiveTablespace.
  let liveTablespace: { tablespace: string; location: string | null } = {
    tablespace: "pg_default",
    location: null,
  };
  // BUG-412: the rows another layer holds in the stage table,
  // as the clear guard counts them. Tests pin it with
  // setOtherLayerRows to drive the batched-DELETE fallback.
  let otherLayerRows = 0;
  return {
    statements,
    stageRows: () => [...stage],
    checkpoint: (loader: string) => checkpoints.get(loader),
    setRelationBytes(value: number) {
      relationBytes = value;
    },
    setLiveTablespace(tablespace: string, location: string | null) {
      liveTablespace = { tablespace, location };
    },
    setOtherLayerRows(value: number) {
      otherLayerRows = value;
    },
    seedStage(seqs: number[]) {
      stage = [...seqs];
    },
    seedCheckpoint(row: CheckpointRow) {
      checkpoints.set(row.loader, { ...row });
    },
    async query(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK")
        return { rows: [], rowCount: 0 };
      // BUG-413: the prepare() self-repair — the stage table
      // exists in this fake, so the existence check answers
      // "present" and no CREATE is ever issued. A CREATE that
      // did arrive is accepted (recorded in statements like
      // every other query) and changes nothing.
      if (sql.includes("to_regclass")) return { rows: [{ oid: 12345 }], rowCount: 1 };
      if (
        sql.startsWith("CREATE TABLE IF NOT EXISTS ") ||
        sql.startsWith("CREATE INDEX IF NOT EXISTS ")
      )
        return { rows: [], rowCount: 0 };
      // BUG-412: the clear TRUNCATE — the whole stage table goes.
      if (sql.startsWith("TRUNCATE ")) {
        stage = [];
        return { rows: [], rowCount: 0 };
      }
      // BUG-412: the gate's staged-bytes measurement.
      if (sql.includes("pg_total_relation_size")) {
        return { rows: [{ bytes: relationBytes ?? stage.length * 1024 }] };
      }
      // BUG-412 follow-up: the gate's tablespace lookup for
      // the live table.
      if (sql.includes("pg_tablespace_location")) {
        return {
          rows: [{ tablespace: liveTablespace.tablespace, location: liveTablespace.location }],
        };
      }
      // BUG-412: the clear guard — rows for another layer.
      if (sql.includes("<> $1")) {
        return { rows: [{ n: otherLayerRows }], rowCount: 1 };
      }
      // BUG-412: the gate's total staged-row count.
      if (/^SELECT count\(\*\)::int AS n FROM \w+$/.test(sql.trim())) {
        return { rows: [{ n: stage.length }], rowCount: 1 };
      }
      // BUG-412: the batched-DELETE fallback — at most LIMIT
      // rows go per statement, and the rowCount is what ends
      // the loop. This must match before the generic DELETE
      // below, which deletes the whole stage at once.
      if (sql.includes("ctid IN (SELECT ctid FROM")) {
        const limit = params[params.length - 1] as number;
        const deleted = Math.min(limit, stage.length);
        stage = stage.slice(deleted);
        return { rows: [], rowCount: deleted };
      }
      if (/FROM loader_checkpoint WHERE loader =/.test(sql) && sql.trim().startsWith("SELECT")) {
        const row = checkpoints.get(params[0] as string);
        return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
      }
      if (/INSERT INTO loader_checkpoint/.test(sql)) {
        checkpoints.set(params[0] as string, {
          loader: params[0] as string,
          edition: params[1] as string,
          expected: params[2] as number | null,
          next_start_index: params[3] as number,
          read_count: params[4] as number,
          filed_count: params[5] as number,
          state: JSON.parse(params[6] as string) as Record<string, unknown>,
        });
        return { rows: [], rowCount: 1 };
      }
      if (/DELETE FROM loader_checkpoint WHERE loader =/.test(sql)) {
        const had = checkpoints.delete(params[0] as string);
        return { rows: [], rowCount: had ? 1 : 0 };
      }
      if (/SELECT count\(\*\)::int AS n, coalesce\(sum\(seq\)/.test(sql)) {
        return {
          rows: [{ n: stage.length, s: stage.reduce((a, b) => a + b, 0) }],
          rowCount: 1,
        };
      }
      if (/DELETE FROM \w+ WHERE seq >=/.test(sql)) {
        const before = stage.length;
        stage = stage.filter((seq) => seq < (params[0] as number));
        return { rows: [], rowCount: before - stage.length };
      }
      if (/DELETE FROM \w+/.test(sql)) {
        const n = stage.length;
        stage = [];
        return { rows: [], rowCount: n };
      }
      throw new Error(`fake client: unhandled statement: ${sql.slice(0, 80)}`);
    },
  };
}

const LOADER = "load-test";
const EDITION = "2026-01";

describe("validateCheckpoint (the resume contract)", () => {
  const staged = { count: 1_000, sum: (1_000 * 999) / 2 };
  const checkpoint = {
    loader: LOADER,
    edition: EDITION,
    expected: 2_000,
    next_start_index: 1_000,
    read_count: 1_000,
    filed_count: 1_000,
    state: {},
  };

  it("trusts a checkpoint for the same edition, count and contiguous prefix", () => {
    expect(
      validateCheckpoint({ checkpoint, edition: EDITION, expected: 2_000, staged }).resumed,
    ).toBe(true);
  });

  it("trusts a checkpoint when the staged prefix runs past it (the interrupted chunk)", () => {
    const past = { count: 1_200, sum: (1_200 * 1_199) / 2 };
    expect(
      validateCheckpoint({ checkpoint, edition: EDITION, expected: 2_000, staged: past }).resumed,
    ).toBe(true);
  });

  it("refuses a checkpoint from another edition", () => {
    const check = validateCheckpoint({
      checkpoint,
      edition: "2026-02",
      expected: 2_000,
      staged,
    });
    expect(check.resumed).toBe(false);
    expect(check.reason).toMatch(/edition changed/);
  });

  it("refuses a checkpoint when the expected count moved", () => {
    const check = validateCheckpoint({
      checkpoint,
      edition: EDITION,
      expected: 2_100,
      staged,
    });
    expect(check.resumed).toBe(false);
    expect(check.reason).toMatch(/expected count changed/);
  });

  it("skips the expected-count check when the total is unknown", () => {
    expect(
      validateCheckpoint({ checkpoint, edition: EDITION, expected: null, staged }).resumed,
    ).toBe(true);
  });

  it("refuses staged rows with a gap in their seqs", () => {
    const gapped = { count: 1_000, sum: (1_000 * 999) / 2 + 7 };
    const check = validateCheckpoint({
      checkpoint,
      edition: EDITION,
      expected: 2_000,
      staged: gapped,
    });
    expect(check.resumed).toBe(false);
    expect(check.reason).toMatch(/not contiguous/);
  });

  it("refuses staged rows short of the checkpoint", () => {
    const short = { count: 900, sum: (900 * 899) / 2 };
    const check = validateCheckpoint({
      checkpoint,
      edition: EDITION,
      expected: 2_000,
      staged: short,
    });
    expect(check.resumed).toBe(false);
    expect(check.reason).toMatch(/checkpoint says 1,000/);
  });

  it("refuses a resume point outside the read", () => {
    const pastEnd = { ...checkpoint, next_start_index: 2_001 };
    const check = validateCheckpoint({
      checkpoint: pastEnd,
      edition: EDITION,
      expected: 2_000,
      staged,
    });
    expect(check.resumed).toBe(false);
    expect(check.reason).toMatch(/outside 0/);
  });

  it("proves a 1-based identity prefix with seqBase 1", () => {
    const staged1 = { count: 1_000, sum: (1_000 * 1_001) / 2 };
    expect(
      validateCheckpoint({
        checkpoint,
        edition: EDITION,
        expected: 2_000,
        staged: staged1,
        seqBase: 1,
      }).resumed,
    ).toBe(true);
    const gapped1 = { count: 1_000, sum: (1_000 * 1_001) / 2 + 7 };
    expect(
      validateCheckpoint({
        checkpoint,
        edition: EDITION,
        expected: 2_000,
        staged: gapped1,
        seqBase: 1,
      }).resumed,
    ).toBe(false);
  });
});

describe("createLoaderResume (the per-run handle)", () => {
  it("starts from zero with no checkpoint, clearing stale staging", async () => {
    const fake = createFakeClient();
    fake.seedStage([0, 1, 2]);
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
    });
    const prep = await resume.prepare({ edition: EDITION, expected: 2_000 });
    expect(prep.resumed).toBe(false);
    expect(fake.stageRows()).toHaveLength(0);
    expect(resume.resumeNote()).toBe("the start (nothing staged yet)");
  });

  it("resumes from a checkpoint, seeds takeSeq, and trims the tail past it", async () => {
    const fake = createFakeClient();
    // 1,200 staged rows (seqs 0..1,199): the checkpoint covers
    // 1,000 and the last 200 are the interrupted chunk's.
    fake.seedStage(Array.from({ length: 1_200 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 2_000,
      next_start_index: 1_000,
      read_count: 1_000,
      filed_count: 1_000,
      state: {},
    });
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-test",
      log: (line: string) => lines.push(line),
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      progress,
    });
    const prep = await resume.prepare({ edition: EDITION, expected: 2_000 });
    expect(prep.resumed).toBe(true);
    expect(fake.stageRows()).toHaveLength(1_000);
    expect(resume.takeSeq(5)).toBe(1_000);
    expect(resume.takeSeq(5)).toBe(1_005);
    expect(resume.resumeNote()).toBe("checkpoint 1,000 (edition 2026-01)");
    expect(lines.some((l) => /trimmed 200 staged rows past the checkpoint/.test(l))).toBe(true);
    expect(lines.some((l) => /resuming from checkpoint · 1,000 rows staged/.test(l))).toBe(true);
    expect(lines.every((l) => !l.startsWith("load-"))).toBe(true);
  });

  it("discards a stale checkpoint and its staging, with a reason", async () => {
    const fake = createFakeClient();
    fake.seedStage(Array.from({ length: 500 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: "2025-01",
      expected: 2_000,
      next_start_index: 500,
      read_count: 500,
      filed_count: 500,
      state: {},
    });
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-test",
      log: (line: string) => lines.push(line),
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      progress,
    });
    const prep = await resume.prepare({ edition: EDITION, expected: 2_000 });
    expect(prep.resumed).toBe(false);
    expect(prep.reason).toMatch(/edition changed/);
    expect(fake.stageRows()).toHaveLength(0);
    expect(fake.checkpoint(LOADER)).toBeUndefined();
    expect(lines.some((l) => /discarding stale checkpoint · edition changed/.test(l))).toBe(true);
  });

  it("--restart discards a valid checkpoint and starts from zero", async () => {
    const fake = createFakeClient();
    fake.seedStage(Array.from({ length: 500 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 2_000,
      next_start_index: 500,
      read_count: 500,
      filed_count: 500,
      state: {},
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      restart: true,
    });
    const prep = await resume.prepare({ edition: EDITION, expected: 2_000 });
    expect(prep.resumed).toBe(false);
    expect(prep.reason).toBe("restart requested");
    expect(fake.stageRows()).toHaveLength(0);
    expect(fake.checkpoint(LOADER)).toBeUndefined();
  });

  it("writes one checkpoint line per chunk and clears staging + checkpoint together", async () => {
    const fake = createFakeClient();
    fake.seedStage(Array.from({ length: 500 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 2_000,
      next_start_index: 500,
      read_count: 500,
      filed_count: 500,
      state: {},
    });
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-test",
      log: (line: string) => lines.push(line),
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      progress,
    });
    await resume.prepare({ edition: EDITION, expected: 2_000 });
    await resume.checkpoint({
      edition: EDITION,
      expected: 2_000,
      nextStartIndex: 1_000,
      read: 1_000,
      filed: 1_000,
      state: { phase: "parse" },
      unit: "rows",
    });
    expect(fake.checkpoint(LOADER)?.filed_count).toBe(1_000);
    expect(fake.checkpoint(LOADER)?.state).toEqual({ phase: "parse" });
    expect(
      lines.some((l) =>
        /checkpoint 1,000\/2,000 rows \(50%\) · staged 1,000 · resume from 1,000/.test(l),
      ),
    ).toBe(true);
    expect(resume.resumeNote()).toBe("checkpoint 1,000 (edition 2026-01)");
    await resume.clear();
    expect(fake.stageRows()).toHaveLength(0);
    expect(fake.checkpoint(LOADER)).toBeUndefined();
    expect(lines.some((l) => /staging cleared · checkpoint removed/.test(l))).toBe(true);
  });

  it("names the swap in the resume note once the read is fully checkpointed", async () => {
    const fake = createFakeClient();
    fake.seedStage(Array.from({ length: 2_000 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 2_000,
      next_start_index: 2_000,
      read_count: 2_000,
      filed_count: 2_000,
      state: {},
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
    });
    await resume.prepare({ edition: EDITION, expected: 2_000 });
    expect(resume.resumeNote()).toMatch(/^the swap — the staged read stands checkpointed/);
  });
});

describe("BUG-412 — the pre-filing disk gate and the TRUNCATE clear (generic path)", () => {
  const GB = 1024 ** 3;
  // Same live scale as the flood test: the surface-water
  // staging measured 3 Dec 2026, against today's 3.4 GB
  // free on the play server's main disk.
  const STAGED_BYTES = 20_651_991_040;
  const DISK_FREE_TODAY = 3_400_000_000;

  const collectProgress = () => {
    const lines: string[] = [];
    const progress = createProgressLogger({
      name: "load-test",
      log: (line: string) => lines.push(line),
    });
    return { lines, progress };
  };

  it("gate passes when headroom suffices, and logs the numbers", async () => {
    const fake = createFakeClient();
    const { lines, progress } = collectProgress();
    fake.seedStage(Array.from({ length: 100 }, (_, i) => i));
    fake.setRelationBytes(100 * 1024);
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      progress,
    });
    const verdict = await resume.checkDiskGate({ freeBytes: 100 * GB });
    expect(verdict.ok).toBe(true);
    expect(
      lines.some((l) =>
        /disk gate passed · staged 100\.0 KB \(100 rows\) · live \+100\.0 KB · WAL ~200\.0 KB · margin 5\.0 GB · needs 5\.0 GB · free 100\.0 GB/.test(
          l,
        ),
      ),
    ).toBe(true);
  });

  it("gate refuses a surface-water-scale filing on today's disk, staging untouched", async () => {
    const fake = createFakeClient();
    const { lines, progress } = collectProgress();
    fake.seedStage(Array.from({ length: 10 }, (_, i) => i));
    fake.setRelationBytes(STAGED_BYTES);
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      progress,
    });
    let caught: unknown;
    try {
      await resume.checkDiskGate({ freeBytes: DISK_FREE_TODAY });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DiskGateRefusal);
    expect((caught as DiskGateRefusal).code).toBe("DISK_GATE_REFUSED");
    expect(
      lines.some((l) =>
        /disk gate refused · staged 19\.2 GB \(10 rows\) · live \+19\.2 GB · WAL ~38\.5 GB · margin 5\.0 GB · needs 62\.7 GB · free 3\.2 GB/.test(
          l,
        ),
      ),
    ).toBe(true);
    // Distinct from a load failure: no "failed" line anywhere.
    expect(lines.every((l) => !/fail/i.test(l))).toBe(true);
    expect(fake.stageRows()).toHaveLength(10);
  });

  it("a refused gate leaves the checkpoint standing too", async () => {
    const fake = createFakeClient();
    fake.seedStage(Array.from({ length: 5 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 5,
      next_start_index: 5,
      read_count: 5,
      filed_count: 5,
      state: {},
    });
    fake.setRelationBytes(STAGED_BYTES);
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
    });
    await expect(resume.checkDiskGate({ freeBytes: DISK_FREE_TODAY })).rejects.toBeInstanceOf(
      DiskGateRefusal,
    );
    expect(fake.stageRows()).toHaveLength(5);
    expect(fake.checkpoint(LOADER)).toBeDefined();
  });

  it("margin boundary: free exactly the required amount passes, one byte less refuses", () => {
    const stagedBytes = 1_000_000;
    const required = stagedBytes + 2 * stagedBytes + DISK_GATE_SAFETY_MARGIN_BYTES;
    expect(evaluateDiskGate({ stagedBytes, freeBytes: required }).ok).toBe(true);
    expect(evaluateDiskGate({ stagedBytes, freeBytes: required - 1 }).ok).toBe(false);
    expect(evaluateDiskGate({ stagedBytes, freeBytes: required - 1 }).shortfallBytes).toBe(1);
  });

  it("TRUNCATE issued when the guard passes, checkpoint deleted in the same transaction", async () => {
    const fake = createFakeClient();
    const { lines, progress } = collectProgress();
    fake.seedStage(Array.from({ length: 250 }, (_, i) => i));
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 250,
      next_start_index: 250,
      read_count: 250,
      filed_count: 250,
      state: {},
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      progress,
    });
    const before = fake.statements.length;
    await resume.clear();
    const after = fake.statements.slice(before);
    expect(after).toContain("TRUNCATE test_stage");
    expect(after.some((s) => s.startsWith("DELETE FROM test_stage"))).toBe(false);
    expect(fake.stageRows()).toHaveLength(0);
    expect(fake.checkpoint(LOADER)).toBeUndefined();
    const order = [
      "BEGIN",
      "TRUNCATE test_stage",
      "DELETE FROM loader_checkpoint WHERE loader = $1",
      "COMMIT",
    ].map((s) => after.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(lines.some((l) => /staging cleared · checkpoint removed$/.test(l))).toBe(true);
  });

  it("batched-DELETE fallback when another layer's rows share the stage table", async () => {
    const fake = createFakeClient();
    const { lines, progress } = collectProgress();
    fake.seedStage(Array.from({ length: 10_005 }, (_, i) => i));
    fake.setOtherLayerRows(2);
    fake.seedCheckpoint({
      loader: LOADER,
      edition: EDITION,
      expected: 10_005,
      next_start_index: 10_005,
      read_count: 10_005,
      filed_count: 10_005,
      state: {},
    });
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      layerColumn: "kind",
      layerValue: "a",
      progress,
    });
    const before = fake.statements.length;
    await resume.clear();
    const after = fake.statements.slice(before);
    expect(after).not.toContain("TRUNCATE test_stage");
    const deletes = after.filter((s) => s.includes("ctid IN (SELECT ctid FROM test_stage"));
    expect(deletes).toHaveLength(3);
    expect(fake.stageRows()).toHaveLength(0);
    expect(fake.checkpoint(LOADER)).toBeUndefined();
    expect(
      lines.some((l) => /staging cleared in batches · 10,005 rows · checkpoint removed/.test(l)),
    ).toBe(true);
  });

  it("liveTable forwards to the gate: the tablespace disk is measured (BUG-412 follow-up)", async () => {
    const fake = createFakeClient();
    const { lines, progress } = collectProgress();
    fake.seedStage(Array.from({ length: 10 }, (_, i) => i));
    fake.setRelationBytes(STAGED_BYTES);
    fake.setLiveTablespace("live_space", "/mnt/additional-disk/pg_live");
    const resume = createLoaderResume(fake as never, {
      loader: LOADER,
      stageTable: "test_stage",
      liveTable: "test_live",
      progress,
    });
    const verdict = await resume.checkDiskGate({
      liveFreeBytes: 99 * GB,
      walFreeBytes: 99 * GB,
      walDir: "/mnt/additional-disk/pg_wal",
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.dataDir).toBe("/mnt/additional-disk/pg_live");
    expect(verdict.dataDirSource).toBe("tablespace live_space");
    expect(fake.statements.some((s) => s.includes("pg_tablespace_location"))).toBe(true);
    expect(lines.some((l) => /free live 99\.0 GB on \/mnt\/additional-disk\/pg_live/.test(l))).toBe(
      true,
    );
  });
});
