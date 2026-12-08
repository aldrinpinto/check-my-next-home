import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  collectLoaderSiblings,
  copyLoaderSiblings,
  loaderAssetsDir,
  ON_DEMAND_LOADERS,
} from "../scripts/copy-loader-siblings.mjs";

// BUG-285 — the on-demand cold loaders' missing siblings.
//
// What is pinned here:
//   (1) the postbuild copy puts the FULL transitive closure of the
//       loaders' sibling imports beside the emitted loader assets,
//       byte for byte, under the exact names the loaders import —
//       not just progress.mjs (the 25 Nov 2026 version of this
//       script copied only that one file, and later loader work
//       added siblings it did not copy, silently re-breaking the
//       spawn — BUG-173, 8 Dec 2026);
//   (2) a missing assets directory fails loudly instead
//       of silently leaving the siblings out;
//   (3) a missing loader asset fails loudly, naming
//       which one the build did not emit;
//   (4) against the real tree, the collected closure is
//       complete: every relative .mjs reference in every
//       file of the closure is itself in the closure.
// The real proof — the bundled loader running for a
// cold postcode and stamping it — is the cold e2e spec
// (e2e/cold.e2e.ts), which runs against the built app.

// A small import graph that exercises the walk: static imports,
// a transitive chain, and the new URL(..., import.meta.url) form
// flood-backup.mjs uses for its runner.
const GRAPH: Record<string, string> = {
  "load-epc.mjs":
    'import "./loader-resume.mjs";\nimport "./progress.mjs";\nexport const MARKER = "load-epc";\n',
  "load-crime.mjs": 'import "./disk-gate.mjs";\nexport const MARKER = "load-crime";\n',
  "load-sold-prices.mjs":
    'import "./flood-resume.mjs";\nexport const MARKER = "load-sold-prices";\n',
  "loader-resume.mjs": 'import "./stage-tables.mjs";\nexport const MARKER = "loader-resume";\n',
  "disk-gate.mjs": 'export const MARKER = "disk-gate";\n',
  "flood-resume.mjs":
    'import "./flood-stream.mjs";\nimport "./flood-backup.mjs";\nexport const MARKER = "flood-resume";\n',
  "flood-stream.mjs": 'export const MARKER = "flood-stream";\n',
  "flood-backup.mjs":
    'const runner = new URL("./flood-backup-run.mjs", import.meta.url);\nexport const MARKER = "flood-backup";\n',
  "flood-backup-run.mjs": 'export const MARKER = "flood-backup-run";\n',
  "stage-tables.mjs": 'export const MARKER = "stage-tables";\n',
  "progress.mjs": 'export const MARKER = "progress";\n',
};

const EXPECTED_SIBLINGS = [
  "disk-gate.mjs",
  "flood-backup-run.mjs",
  "flood-backup.mjs",
  "flood-resume.mjs",
  "flood-stream.mjs",
  "loader-resume.mjs",
  "progress.mjs",
  "stage-tables.mjs",
];

async function fakeRoot(emitted: string[]) {
  const root = await mkdtemp(join(tmpdir(), "bug285-"));
  await mkdir(join(root, "loaders"), { recursive: true });
  for (const [name, content] of Object.entries(GRAPH)) {
    await writeFile(join(root, "loaders", name), content);
  }
  const assets = loaderAssetsDir(root);
  await mkdir(assets, { recursive: true });
  for (const name of emitted) {
    await writeFile(join(assets, `${name}.deadbeef.mjs`), "// emitted loader\n");
  }
  return root;
}

describe("the postbuild copy puts the loaders' sibling closure beside the emitted loader assets (BUG-285)", () => {
  it("copies the full transitive closure next to all three emitted loaders", async () => {
    const root = await fakeRoot(["load-sold-prices", "load-crime", "load-epc"]);
    try {
      const targets = copyLoaderSiblings(root);
      expect(targets).toEqual(EXPECTED_SIBLINGS.map((name) => join(loaderAssetsDir(root), name)));
      for (const name of EXPECTED_SIBLINGS) {
        const target = join(loaderAssetsDir(root), name);
        expect(existsSync(target)).toBe(true);
        expect(await readFile(target, "utf8")).toBe(GRAPH[name]);
      }
      // Nothing else lands in the assets directory.
      expect((await readdir(loaderAssetsDir(root))).sort()).toEqual(
        [
          ...EXPECTED_SIBLINGS,
          "load-crime.deadbeef.mjs",
          "load-epc.deadbeef.mjs",
          "load-sold-prices.deadbeef.mjs",
        ].sort(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails loudly when the assets directory is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "bug285-"));
    try {
      await mkdir(join(root, "loaders"), { recursive: true });
      await writeFile(join(root, "loaders", "progress.mjs"), "export const MARKER = 1;\n");
      expect(() => copyLoaderSiblings(root)).toThrow(/assets directory is missing/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails loudly when a loader asset is missing, naming it", async () => {
    const root = await fakeRoot(["load-sold-prices", "load-epc"]);
    try {
      expect(() => copyLoaderSiblings(root)).toThrow(/did not emit.*load-crime/);
      expect(existsSync(join(loaderAssetsDir(root), "progress.mjs"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("collects a complete closure against the real tree", async () => {
    const repo = join(dirname(__filename), "..");
    const siblings = collectLoaderSiblings(repo);
    // The siblings the three loaders import today (BUG-173).
    for (const name of EXPECTED_SIBLINGS) {
      expect(siblings).toContain(name);
    }
    // Closure check with an independent scan: every relative .mjs
    // literal in every file of the closure (and in the loaders
    // themselves) must itself be in the closure or be a loader.
    const full = new Set([...siblings, ...ON_DEMAND_LOADERS.map((name) => `${name}.mjs`)]);
    const literal = /["'](\.\/[\w.-]+\.mjs)["']/g;
    for (const file of full) {
      const source = await readFile(join(repo, "loaders", file), "utf8");
      for (const match of source.matchAll(literal)) {
        expect(full.has(match[1].slice(2))).toBe(true);
      }
    }
  });
});
