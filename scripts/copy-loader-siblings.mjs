// Copy the on-demand loaders' sibling modules beside the emitted loader
// assets, so the loader child the app spawns can resolve its imports.
//
// Why this file exists (BUG-285): in the built app, Turbopack emits each
// on-demand loader (load-sold-prices, load-crime, load-epc) as a single
// hashed file under .next/server/assets/ — but the loaders import sibling
// modules (./loader-resume.mjs, ./disk-gate.mjs, ...) that live in
// loaders/, and Turbopack does not copy them. The spawned child then dies
// at once with ERR_MODULE_NOT_FOUND, the brain's catch swallows it, and a
// cold postcode's sold prices / crime / EPC stay "still being gathered"
// forever. This postbuild step copies the siblings beside the assets.
//
// The script went stale once already (BUG-173, 8 Dec 2026): it was written
// on 25 Nov 2026, when progress.mjs was the loaders' only sibling import,
// and it copied only that one file. Later loader work added more siblings
// — resume support (BUG-368, 26 Nov), transient retry (BUG-385, 27 Nov),
// the pre-filing disk gate (BUG-412, 3 Dec) — and the spawn broke again
// silently, because the guards below only checked that the loader ASSETS
// exist, not that the sibling set was complete. So this script no longer
// names the siblings: it walks the loaders' relative-import graph at
// build time and copies the full transitive closure. A loader that gains
// a new sibling is covered by the next build with no edit here, and a
// loader that references a sibling that does not exist fails the build
// loudly instead of breaking the spawn at runtime.
//
// Fail loud: if .next/server/assets/ is missing, or the build did not
// emit an asset for any of the three loaders, throw — a silent skip
// would leave the on-demand loads broken in production.
import { copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The on-demand loaders whose bundled assets need the
// siblings beside them (names without the hash the
// bundler appends).
export const ON_DEMAND_LOADERS = ["load-sold-prices", "load-crime", "load-epc"];

export function loaderAssetsDir(root = REPO_ROOT) {
  return join(root, ".next", "server", "assets");
}

// The four forms a loader source file can reference a sibling by: a
// static import, a bare side-effect import, a dynamic import(), or a
// new URL(..., import.meta.url) (flood-backup.mjs resolves its runner
// that way). JSDoc import("./...") type references match the
// dynamic-import form too — they name the same file, so following them
// is harmless.
const RELATIVE_MJS = new RegExp(
  [
    String.raw`from\s+["'](\.\/[\w.-]+\.mjs)["']`,
    String.raw`import\s+["'](\.\/[\w.-]+\.mjs)["']`,
    String.raw`import\s*\(\s*["'](\.\/[\w.-]+\.mjs)["']\s*\)`,
    String.raw`new\s+URL\(\s*["'](\.\/[\w.-]+\.mjs)["']`,
  ].join("|"),
  "g",
);

// The full transitive closure of relative .mjs imports reachable from the
// three on-demand loaders, minus the loaders themselves (the build emits
// those as assets). Returns sorted basenames, e.g. ["disk-gate.mjs", ...].
export function collectLoaderSiblings(root = REPO_ROOT) {
  const loadersDir = join(root, "loaders");
  const seen = new Set();
  const queue = ON_DEMAND_LOADERS.map((name) => `${name}.mjs`);
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const path = join(loadersDir, file);
    if (!existsSync(path)) {
      throw new Error(
        `copy-loader-siblings: loaders/${file} is missing, but an on-demand loader references it`,
      );
    }
    const source = readFileSync(path, "utf8");
    for (const match of source.matchAll(RELATIVE_MJS)) {
      const next = (match[1] ?? match[2] ?? match[3] ?? match[4]).slice(2);
      if (!seen.has(next)) queue.push(next);
    }
  }
  const loaderFiles = new Set(ON_DEMAND_LOADERS.map((name) => `${name}.mjs`));
  return [...seen].filter((file) => !loaderFiles.has(file)).sort();
}

export function copyLoaderSiblings(root = REPO_ROOT) {
  const assetsDir = loaderAssetsDir(root);
  if (!existsSync(assetsDir)) {
    throw new Error(
      `copy-loader-siblings: the assets directory is missing (${assetsDir}) — the build did not emit the loader children; refusing to guess where they went`,
    );
  }
  const emitted = readdirSync(assetsDir);
  const missing = ON_DEMAND_LOADERS.filter(
    (name) => !emitted.some((file) => file.startsWith(`${name}.`) && file.endsWith(".mjs")),
  );
  if (missing.length > 0) {
    throw new Error(
      `copy-loader-siblings: the build did not emit these on-demand loader assets in ${assetsDir}: ${missing.join(", ")} — refusing to copy the siblings beside assets that are not there`,
    );
  }
  const siblings = collectLoaderSiblings(root);
  const targets = [];
  for (const sibling of siblings) {
    const source = join(root, "loaders", sibling);
    const target = join(assetsDir, sibling);
    copyFileSync(source, target);
    targets.push(target);
  }
  console.log(`copied ${siblings.length} loader siblings to ${assetsDir}: ${siblings.join(", ")}`);
  return targets;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  copyLoaderSiblings();
}
