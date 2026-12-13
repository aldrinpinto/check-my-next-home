import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import { resolveCodeVersion, writeCodeVersion } from "../scripts/code-version.mjs";

// The code-version resolver (BUG-457): the git SHA the
// district cache carries as its deploy marker. The
// resolution order is env, then `git rev-parse HEAD`,
// then parsing .git/HEAD by hand (the Docker build image
// carries the .git tree but no git binary); nothing
// resolves to null, never a throw.

const SHA = /^[0-9a-f]{40}$/;
const noGit = () => {
  throw new Error("git not available");
};

describe("code-version — resolveCodeVersion", () => {
  it("the env override wins over git and the .git files", () => {
    const sha = resolveCodeVersion({
      env: { NODE_ENV: "test", CMNH_CODE_VERSION: "  abc123  " },
      cwd: "/nonexistent",
      runGit: noGit,
    });
    expect(sha).toBe("abc123");
  });

  it("git rev-parse HEAD resolves the checkout's SHA", () => {
    const root = join(process.cwd());
    const expected = execSync("git rev-parse HEAD", { cwd: root, encoding: "utf8" }).trim();
    expect(SHA.test(expected)).toBe(true);
    expect(resolveCodeVersion({ env: { NODE_ENV: "test" }, cwd: root })).toBe(expected);
  });

  it("parsing .git/HEAD by hand resolves the SHA when git is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const gitDir = join(dir, ".git");
      mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
      const sha = "a".repeat(40);
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(gitDir, "refs", "heads", "main"), `${sha}\n`);
      expect(resolveCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit })).toBe(sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a detached HEAD carrying the SHA directly resolves it", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const gitDir = join(dir, ".git");
      mkdirSync(gitDir, { recursive: true });
      const sha = "b".repeat(40);
      writeFileSync(join(gitDir, "HEAD"), `${sha}\n`);
      expect(resolveCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit })).toBe(sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a packed ref resolves it when the loose ref file is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const gitDir = join(dir, ".git");
      mkdirSync(gitDir, { recursive: true });
      const sha = "c".repeat(40);
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(
        join(gitDir, "packed-refs"),
        `# pack-refs with: peeled fully-peeled\n${sha} refs/heads/main\n`,
      );
      expect(resolveCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit })).toBe(sha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nothing resolvable returns null, never a throw", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      expect(resolveCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("code-version — writeCodeVersion (BUG-492)", () => {
  it("a valid existing file is kept byte-identical when git is unavailable and .git is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const sha = "d".repeat(40);
      const bytes = `${sha}\n`;
      writeFileSync(join(dir, ".code-version"), bytes);
      const kept = writeCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit });
      expect(kept).toBe(sha);
      expect(readFileSync(join(dir, ".code-version"), "utf8")).toBe(bytes);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a valid existing file wins over the env override", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const sha = "e".repeat(40);
      writeFileSync(join(dir, ".code-version"), `${sha}\n`);
      const kept = writeCodeVersion({
        env: { NODE_ENV: "test", CMNH_CODE_VERSION: "f".repeat(40) },
        cwd: dir,
        runGit: noGit,
      });
      expect(kept).toBe(sha);
      expect(readFileSync(join(dir, ".code-version"), "utf8")).toBe(`${sha}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an invalid existing file is replaced by the resolved SHA", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      writeFileSync(join(dir, ".code-version"), "not-a-sha\n");
      const sha = "a".repeat(40);
      const written = writeCodeVersion({
        env: { NODE_ENV: "test", CMNH_CODE_VERSION: sha },
        cwd: dir,
        runGit: noGit,
      });
      expect(written).toBe(sha);
      expect(readFileSync(join(dir, ".code-version"), "utf8")).toBe(`${sha}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an invalid existing file is removed when nothing resolves", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      writeFileSync(join(dir, ".code-version"), "not-a-sha\n");
      const written = writeCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit });
      expect(written).toBeNull();
      expect(existsSync(join(dir, ".code-version"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an absent file resolves via git and is written", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const sha = "b".repeat(40);
      const written = writeCodeVersion({
        env: { NODE_ENV: "test" },
        cwd: dir,
        runGit: () => `${sha}\n`,
      });
      expect(written).toBe(sha);
      expect(readFileSync(join(dir, ".code-version"), "utf8")).toBe(`${sha}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an absent file resolves via the hand-parsed .git when git is unavailable", () => {
    const dir = mkdtempSync(join(tmpdir(), "code-version-"));
    try {
      const gitDir = join(dir, ".git");
      mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
      const sha = "c".repeat(40);
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(gitDir, "refs", "heads", "main"), `${sha}\n`);
      const written = writeCodeVersion({ env: { NODE_ENV: "test" }, cwd: dir, runGit: noGit });
      expect(written).toBe(sha);
      expect(readFileSync(join(dir, ".code-version"), "utf8")).toBe(`${sha}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
