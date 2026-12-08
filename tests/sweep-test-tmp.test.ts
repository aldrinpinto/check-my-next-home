import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEAKING_TEST_TMP_PREFIXES,
  SWEEP_MAX_AGE_MS,
  sweepTestTmp,
} from "../scripts/sweep-test-tmp.mjs";

// The /tmp sweep (BUG-427): the test suite leaves cmnh-* temp dirs
// behind — 12 per full run from 7 test files — and nothing ever
// deleted them until /tmp filled and prepush failed ENOSPC. These
// tests pin the sweep's own behaviour against a fake temp dir: what
// it removes, what it must leave alone, and what it reports.

const THREE_HOURS_MS = 3 * 60 * 60 * 1000;

let root: string;

function makeDir(name: string, ageMs = 0) {
  const path = join(root, name);
  mkdirSync(path);
  if (ageMs > 0) {
    const old = new Date(Date.now() - ageMs);
    utimesSync(path, old, old);
  }
  return path;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("sweepTestTmp", () => {
  it("removes an old dir with a pinned leaking prefix", () => {
    const path = makeDir("cmnh-zip-AbCdEf", THREE_HOURS_MS);
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual(["cmnh-zip-AbCdEf"]);
    expect(() => lstatSync(path)).toThrow();
  });

  it("keeps a young dir with a pinned leaking prefix", () => {
    makeDir("cmnh-crime-stub-AbCdEf");
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual([]);
    expect(result.kept).toBe(1);
    expect(lstatSync(join(root, "cmnh-crime-stub-AbCdEf")).isDirectory()).toBe(true);
  });

  it("keeps an old dir whose prefix is not pinned", () => {
    makeDir("other-old-AbCdEf", THREE_HOURS_MS);
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual([]);
    expect(lstatSync(join(root, "other-old-AbCdEf")).isDirectory()).toBe(true);
  });

  it("keeps an old loader dir — loader prefixes are out of scope", () => {
    makeDir("cmnh-streets-AbCdEf", THREE_HOURS_MS);
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual([]);
    expect(lstatSync(join(root, "cmnh-streets-AbCdEf")).isDirectory()).toBe(true);
  });

  it("keeps an old file with a pinned prefix — directories only", () => {
    const path = join(root, "cmnh-progress-AbCdEf");
    writeFileSync(path, "not a dir");
    const old = new Date(Date.now() - THREE_HOURS_MS);
    utimesSync(path, old, old);
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual([]);
    expect(lstatSync(path).isFile()).toBe(true);
  });

  it("keeps a symlink with a pinned prefix and leaves its target intact", () => {
    const target = makeDir("target-dir", THREE_HOURS_MS);
    symlinkSync(target, join(root, "cmnh-gs-test-AbCdEf"), "dir");
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual([]);
    expect(lstatSync(join(root, "cmnh-gs-test-AbCdEf")).isSymbolicLink()).toBe(true);
    expect(lstatSync(target).isDirectory()).toBe(true);
  });

  it("reports free space as a positive number of bytes", () => {
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.freeBytesBefore).toBeGreaterThan(0);
    expect(result.freeBytesAfter).toBeGreaterThan(0);
  });

  it("treats the 2-hour age bound as the cutoff", () => {
    makeDir("cmnh-company-titles-AbCdEf", SWEEP_MAX_AGE_MS + 1000);
    makeDir("cmnh-company-snapshots-AbCdEf", SWEEP_MAX_AGE_MS - 1000);
    const result = sweepTestTmp({ tmpDir: root });
    expect(result.removed).toEqual(["cmnh-company-titles-AbCdEf"]);
  });
});

describe("LEAKING_TEST_TMP_PREFIXES", () => {
  it("pins exactly the 8 prefixes found leaking in /tmp", () => {
    expect([...LEAKING_TEST_TMP_PREFIXES].sort()).toEqual(
      [
        "cmnh-company-snapshots-",
        "cmnh-company-titles-",
        "cmnh-crime-loader-",
        "cmnh-crime-stub-",
        "cmnh-gs-test-",
        "cmnh-gs195-",
        "cmnh-progress-",
        "cmnh-zip-",
      ].sort(),
    );
  });

  it("contains no loader prefix", () => {
    const loaderPrefixes = [
      "cmnh-streets-",
      "cmnh-osm-places-",
      "cmnh-ev-",
      "cmnh-statxplore-",
      "cmnh-greenspace-",
      "cmnh-company-ownership-",
      "cmnh-ocm-canary-",
    ];
    for (const loaderPrefix of loaderPrefixes) {
      expect(LEAKING_TEST_TMP_PREFIXES).not.toContain(loaderPrefix);
    }
  });
});
