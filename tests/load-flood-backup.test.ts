// Step 6 backup copy (3 Dec 2026): after each successful flood
// swap, the loader writes a fresh compressed copy of the live
// table to the main disk. These tests run the copy logic against
// a real temp directory and a fake spawn (no docker, no database
// — the dump bytes and the pg_restore listing are canned), plus
// the resume-handle hook that kicks the copy off after clear().

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  BACKUP_GROWTH_FACTOR,
  BACKUP_MARGIN_BYTES,
  checkBackupSpace,
  estimateCopyBytes,
  formatBytes,
  isBackupTable,
  runBackupCopy,
  spawnBackupCopy,
} from "../loaders/flood-backup.mjs";
import { createFloodResume } from "../loaders/flood-resume.mjs";

const GiB = 1024 ** 3;
const DUMP_BYTES = "PGDMP-FAKE-DUMP-BYTES-flood-layers";
function tocFor(table: string) {
  return [
    ";",
    "; Archive created at 2026-12-03 05:22:05 UTC",
    ";     dbname: check_my_next_home",
    ";     TOC Entries: 6",
    ";     Compression: gzip",
    ";     Dump Version: 1.16-0",
    ";     Format: CUSTOM",
    ";     Integer: 4 bytes",
    ";",
    `456; 1259 20130 TABLE public ${table} cmnh`,
    `4944; 0 20130 TABLE DATA public ${table} cmnh`,
    `4792; 2606 20137 CONSTRAINT public ${table} ${table}_pkey cmnh`,
    `4790; 1259 20138 INDEX public ${table}_geom_idx cmnh`,
    "",
  ].join("\n");
}
function tocWithoutData(table: string) {
  return tocFor(table).replace(`4944; 0 20130 TABLE DATA public ${table} cmnh\n`, "");
}

type ChildSpec = { stdout?: string; stderr?: string; code?: number };

// The shape runBackupCopy needs from a spawned child: an
// EventEmitter it can await "close" on, plus stdout/stderr
// streams and a writable stdin.
type FakeChild = EventEmitter & {
  stdout: Readable;
  stderr: EventEmitter;
  stdin: PassThrough;
};

// A fake child_process.spawn: the caller wires up stdout/stderr
// and awaits "close", exactly like the real one. Specs are
// consumed in call order (dump first, restore-list second).
function makeFakeSpawn(specs: ChildSpec[] | ((cmd: string, args: string[]) => ChildSpec)) {
  const calls: { cmd: string; args: string[] }[] = [];
  let index = 0;
  const spawnFn = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    const spec = typeof specs === "function" ? specs(cmd, args) : (specs[index++] ?? {});
    const child = new EventEmitter() as FakeChild;
    child.stdout = Readable.from([Buffer.from(spec.stdout ?? "")]);
    child.stderr = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdin.resume();
    if (spec.stderr) {
      queueMicrotask(() => child.stderr.emit("data", Buffer.from(spec.stderr as string)));
    }
    setImmediate(() => child.emit("close", spec.code ?? 0));
    return child;
  };
  return { spawnFn, calls };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), "cmnh-backup-test-"));
}

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

describe("Step 6 — allowlist, sizing, space check", () => {
  it("only the two flood tables on the new disk get a backup copy", () => {
    expect(isBackupTable("flood_layers")).toBe(true);
    expect(isBackupTable("flood_climate_layers")).toBe(true);
    expect(isBackupTable("flood_defences")).toBe(false);
    expect(isBackupTable("schools")).toBe(false);
    expect(isBackupTable("")).toBe(false);
  });

  it("estimates from the old copy when one exists, else from the live size", () => {
    expect(estimateCopyBytes({ liveBytes: 30 * GiB, oldCopyBytes: 10 * GiB })).toBe(
      Math.ceil(10 * GiB * BACKUP_GROWTH_FACTOR),
    );
    expect(estimateCopyBytes({ liveBytes: 30 * GiB, oldCopyBytes: null })).toBe(
      Math.ceil(30 * GiB * 0.6),
    );
  });

  it("refuses when the copy would leave less than the 5 GiB margin", () => {
    expect(checkBackupSpace({ freeBytes: 40 * GiB, estimateBytes: 18 * GiB }).ok).toBe(true);
    expect(checkBackupSpace({ freeBytes: 40 * GiB, estimateBytes: 18 * GiB }).remainingBytes).toBe(
      22 * GiB,
    );
    const short = checkBackupSpace({ freeBytes: 20 * GiB, estimateBytes: 18 * GiB });
    expect(short.ok).toBe(false);
    expect(short.reason).toMatch(/would leave 2\.0 GiB free/);
    // Exactly the margin remaining is enough.
    expect(checkBackupSpace({ freeBytes: 23 * GiB, estimateBytes: 18 * GiB }).ok).toBe(true);
    expect(BACKUP_MARGIN_BYTES).toBe(5 * GiB);
  });

  it("formats bytes for the log lines", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(5 * GiB)).toBe("5.0 GiB");
  });
});

describe("runBackupCopy — the copy sequence", () => {
  it("writes, verifies, then replaces the old copy (and records the checksum)", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "flood_layers.dump"), "OLD-COPY");
      const { spawnFn, calls } = makeFakeSpawn([
        { stdout: DUMP_BYTES },
        { stdout: tocFor("flood_layers") },
      ]);
      const lines: string[] = [];
      const result = await runBackupCopy({
        table: "flood_layers",
        dir,
        spawnFn,
        measureLive: async () => 30 * GiB,
        freeBytes: () => 40 * GiB,
        log: (line: string) => lines.push(line),
      });
      expect(result.status).toBe("done");
      expect(result.checksum).toBe(sha256(DUMP_BYTES));
      expect(readFileSync(join(dir, "flood_layers.dump"), "utf8")).toBe(DUMP_BYTES);
      expect(readdirSync(dir).filter((n) => n.includes(".dump.tmp-"))).toHaveLength(0);
      expect(calls[0].cmd).toBe("docker");
      expect(calls[0].args).toContain("pg_dump");
      expect(calls[0].args).toContain("flood_layers");
      expect(calls[1].args).toContain("pg_restore");
      expect(lines.some((l) => l.includes("done"))).toBe(true);
      expect(lines.some((l) => l.includes(sha256(DUMP_BYTES)))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the first copy from the live-size estimate when no old copy exists", async () => {
    const dir = tempDir();
    try {
      const { spawnFn } = makeFakeSpawn([
        { stdout: DUMP_BYTES },
        { stdout: tocFor("flood_climate_layers") },
      ]);
      const result = await runBackupCopy({
        table: "flood_climate_layers",
        dir,
        spawnFn,
        measureLive: async () => 5 * GiB,
        freeBytes: () => 40 * GiB,
        log: () => {},
      });
      expect(result.status).toBe("done");
      expect(existsSync(join(dir, "flood_climate_layers.dump"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips loudly (no failure, no file) when the main disk is too tight", async () => {
    const dir = tempDir();
    try {
      // A sparse 10 GiB old copy (no disk used): the estimate
      // is 11 GiB, so 12 GiB free leaves 1 GiB — under the
      // 5 GiB margin, and the copy must skip, not write.
      const oldPath = join(dir, "flood_layers.dump");
      writeFileSync(oldPath, "OLD-COPY");
      truncateSync(oldPath, 10 * GiB);
      const { spawnFn, calls } = makeFakeSpawn([
        { stdout: DUMP_BYTES },
        { stdout: tocFor("flood_layers") },
      ]);
      const lines: string[] = [];
      const result = await runBackupCopy({
        table: "flood_layers",
        dir,
        spawnFn,
        measureLive: async () => 30 * GiB,
        freeBytes: () => 12 * GiB,
        log: (line: string) => lines.push(line),
      });
      expect(result.status).toBe("skipped");
      expect(calls).toHaveLength(0);
      expect(statSync(oldPath).size).toBe(10 * GiB);
      expect(lines.some((l) => l.includes("skipped"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the old copy when pg_dump fails, and deletes the temp file", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "flood_layers.dump"), "OLD-COPY");
      const { spawnFn } = makeFakeSpawn([{ stdout: "", stderr: "pg_dump: boom", code: 1 }]);
      const lines: string[] = [];
      const result = await runBackupCopy({
        table: "flood_layers",
        dir,
        spawnFn,
        measureLive: async () => 30 * GiB,
        freeBytes: () => 40 * GiB,
        log: (line: string) => lines.push(line),
      });
      expect(result.status).toBe("failed");
      expect(readFileSync(join(dir, "flood_layers.dump"), "utf8")).toBe("OLD-COPY");
      expect(readdirSync(dir).filter((n) => n.includes(".dump.tmp-"))).toHaveLength(0);
      expect(lines.some((l) => l.includes("FAILED") && l.includes("old copy kept"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the old copy when verification fails (archive does not list the table)", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "flood_layers.dump"), "OLD-COPY");
      const { spawnFn } = makeFakeSpawn([
        { stdout: DUMP_BYTES },
        { stdout: tocWithoutData("flood_layers") },
      ]);
      const result = await runBackupCopy({
        table: "flood_layers",
        dir,
        spawnFn,
        measureLive: async () => 30 * GiB,
        freeBytes: () => 40 * GiB,
        log: () => {},
      });
      expect(result.status).toBe("failed");
      expect(readFileSync(join(dir, "flood_layers.dump"), "utf8")).toBe("OLD-COPY");
      expect(readdirSync(dir).filter((n) => n.includes(".dump.tmp-"))).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the old copy when the dump is empty", async () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "flood_layers.dump"), "OLD-COPY");
      const { spawnFn } = makeFakeSpawn([{ stdout: "" }, { stdout: tocFor("flood_layers") }]);
      const result = await runBackupCopy({
        table: "flood_layers",
        dir,
        spawnFn,
        measureLive: async () => 30 * GiB,
        freeBytes: () => 40 * GiB,
        log: () => {},
      });
      expect(result.status).toBe("failed");
      expect(readFileSync(join(dir, "flood_layers.dump"), "utf8")).toBe("OLD-COPY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a table that is not on the allowlist without touching the disk", async () => {
    const dir = tempDir();
    try {
      const { spawnFn, calls } = makeFakeSpawn([
        { stdout: DUMP_BYTES },
        { stdout: tocFor("flood_layers") },
      ]);
      const result = await runBackupCopy({
        table: "flood_defences",
        dir,
        spawnFn,
        measureLive: async () => 30 * GiB,
        freeBytes: () => 40 * GiB,
        log: () => {},
      });
      expect(result.status).toBe("skipped");
      expect(calls).toHaveLength(0);
      expect(readdirSync(dir)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("spawnBackupCopy — the loader-side fire-and-forget", () => {
  it("does nothing when the backup is not enabled", () => {
    const calls: unknown[] = [];
    const result = spawnBackupCopy({
      table: "flood_layers",
      dir: "/tmp",
      spawnFn: (args: unknown) => {
        calls.push(args);
        return { spawned: true, pid: 1 };
      },
      enabled: false,
    });
    expect(result.spawned).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("does nothing for a table that is not on the allowlist", () => {
    const calls: unknown[] = [];
    const result = spawnBackupCopy({
      table: "flood_defences",
      dir: "/tmp",
      spawnFn: (args: unknown) => {
        calls.push(args);
        return { spawned: true, pid: 1 };
      },
      enabled: true,
    });
    expect(result.spawned).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("calls the injected spawner with the table and dir when enabled", () => {
    const calls: { table: string; dir: string }[] = [];
    const result = spawnBackupCopy({
      table: "flood_climate_layers",
      dir: "/backups",
      spawnFn: (args: { table: string; dir: string }) => {
        calls.push(args);
        return { spawned: true, pid: 4242 };
      },
      enabled: true,
    });
    expect(result).toEqual({ spawned: true, pid: 4242 });
    expect(calls).toEqual([{ table: "flood_climate_layers", dir: "/backups" }]);
  });

  it("never throws when the spawner throws", () => {
    const result = spawnBackupCopy({
      table: "flood_layers",
      dir: "/tmp",
      spawnFn: () => {
        throw new Error("spawn exploded");
      },
      enabled: true,
    });
    expect(result.spawned).toBe(false);
  });
});

describe("hook — clear() kicks off the backup copy after a successful swap", () => {
  // The smallest fake client clear() needs: the shared-table
  // count (no other layer), BEGIN/COMMIT, TRUNCATE and the
  // checkpoint DELETE. Anything else throws, so an unexpected
  // query fails the test instead of passing silently.
  function fakeClearClient() {
    return {
      query: async (sql: string) => {
        if (sql.includes("count(*)::int AS n")) return { rows: [{ n: 0 }] };
        if (
          sql === "BEGIN" ||
          sql === "COMMIT" ||
          sql.startsWith("TRUNCATE") ||
          sql.startsWith("DELETE FROM flood_loader_checkpoint")
        )
          return { rows: [], rowCount: 0 };
        throw new Error(`unexpected SQL in clear(): ${sql}`);
      },
    };
  }

  it("spawns the copy for a backup table once the staging is cleared", async () => {
    const dir = tempDir();
    try {
      const calls: { table: string; dir: string }[] = [];
      const handle = createFloodResume(fakeClearClient() as never, {
        loader: "load-flood-zones",
        layerType: "flood_zone",
        stageTable: "flood_stage",
        liveTable: "flood_layers",
        backup: {
          enabled: true,
          dir,
          spawn: (args: { table: string; dir: string }) => {
            calls.push(args);
            return { spawned: true, pid: 7 };
          },
        },
      });
      await handle.clear();
      expect(calls).toEqual([{ table: "flood_layers", dir }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not spawn when the backup is not enabled", async () => {
    const calls: unknown[] = [];
    const handle = createFloodResume(fakeClearClient() as never, {
      loader: "load-flood-zones",
      layerType: "flood_zone",
      stageTable: "flood_stage",
      liveTable: "flood_layers",
      backup: {
        enabled: false,
        spawn: (args: unknown) => {
          calls.push(args);
          return { spawned: true, pid: 7 };
        },
      },
    });
    await handle.clear();
    expect(calls).toHaveLength(0);
  });

  it("does not spawn for a live table that is not on the allowlist", async () => {
    const calls: unknown[] = [];
    const handle = createFloodResume(fakeClearClient() as never, {
      loader: "load-flood-defences",
      layerType: "flood_defence",
      stageTable: "flood_defences_stage",
      liveTable: "flood_defences",
      backup: {
        enabled: true,
        spawn: (args: unknown) => {
          calls.push(args);
          return { spawned: true, pid: 7 };
        },
      },
    });
    await handle.clear();
    expect(calls).toHaveLength(0);
  });
});
