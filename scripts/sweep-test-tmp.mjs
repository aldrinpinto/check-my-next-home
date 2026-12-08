// Sweep stale test temp dirs out of the system temp dir (BUG-427).
//
// THE BUG (8 Dec 2026): the test suite leaves cmnh-* temp dirs in /tmp
// (a 512M tmpfs on this VM) and nothing ever deleted them — 84 stale
// dirs filled /tmp 100% and the first prepush run of the BUG-426 build
// failed ENOSPC. Two full prepush runs leave 12 dirs behind each, all
// from the 7 test files below. This sweep runs at the start of prepush
// (see the "prepush" script in package.json) so the next run starts
// with a clear /tmp, including the stale dirs already sitting there.
//
// PINNED LIST — the only prefixes this sweep will ever delete. Each
// was found in /tmp after two full prepush runs (24 dirs, 12 per run),
// and each source test creates its dir with mkdtemp and never removes
// it. Nothing else is in scope:
//   cmnh-company-titles-     tests/load-company-ownership.test.ts
//   cmnh-company-snapshots-  tests/load-company-ownership.test.ts
//   cmnh-zip-                tests/load-crime-national.test.ts
//   cmnh-crime-stub-         tests/crime.test.ts
//   cmnh-progress-           tests/load-progress.test.ts
//   cmnh-gs195-              tests/load-bug195-streaming.test.ts
//   cmnh-gs-test-            tests/load-os-greenspace.test.ts (module level)
//   cmnh-crime-loader-       tests/state-matrix.test.ts
//
// NOT swept, on purpose. These test prefixes clean up after
// themselves (absent from /tmp after the same two runs):
// cmnh-bug385-greenspace-, cmnh-bug385-crime-national-,
// cmnh-bug385-osm-, cmnh-backup-test-, cmnh-pp-truncated-,
// cmnh-streets-test-, cmnh-report-pdf-, cmnh-report-store-,
// cmnh-report-store-env-. And these loader prefixes are never test
// temp dirs — a loader can run for hours, so they are out of scope
// even when old: cmnh-streets-, cmnh-osm-places-, cmnh-ev-,
// cmnh-statxplore-, cmnh-greenspace-, cmnh-company-ownership-,
// cmnh-ocm-canary-, cmnh-noise-round4 (a fixed dir, not an mkdtemp
// dir). If a prefix starts leaking later it will show up in /tmp
// and can be added here; until then it is left alone.
//
// SAFETY RULES — the sweep deletes a directory only when ALL hold:
// it is a real directory (never a file, never a symlink), its name
// starts with one of the pinned prefixes above, and its mtime is
// older than 2 hours (a running test's dir is minutes old). A single
// entry that cannot be removed is warned about and skipped; a tmp
// dir that cannot be read is warned about, never fatal. The CLI
// always exits 0 — this is a hygiene step, never a reason for
// prepush to go red.

import { readdirSync, rmSync, statSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SWEEP_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours

export const LEAKING_TEST_TMP_PREFIXES = [
  "cmnh-company-titles-",
  "cmnh-company-snapshots-",
  "cmnh-zip-",
  "cmnh-crime-stub-",
  "cmnh-progress-",
  "cmnh-gs195-",
  "cmnh-gs-test-",
  "cmnh-crime-loader-",
];

function freeBytes(dir) {
  try {
    const stats = statfsSync(dir);
    return stats.bfree * stats.bsize;
  } catch {
    return null;
  }
}

function formatMB(bytes) {
  return bytes === null ? "unknown" : `${Math.round(bytes / 1024 / 1024)} MB`;
}

// Remove stale test temp dirs from `tmpDir`. Returns what happened;
// never throws for a single bad entry or an unreadable directory.
export function sweepTestTmp({
  tmpDir = tmpdir(),
  now = Date.now(),
  maxAgeMs = SWEEP_MAX_AGE_MS,
  prefixes = LEAKING_TEST_TMP_PREFIXES,
} = {}) {
  const result = {
    removed: [],
    kept: 0,
    failed: [],
    freeBytesBefore: freeBytes(tmpDir),
    freeBytesAfter: null,
  };
  let entries;
  try {
    entries = readdirSync(tmpDir, { withFileTypes: true });
  } catch (error) {
    console.warn(
      `tmp-sweep (BUG-427): cannot read ${tmpDir} — leaving /tmp alone: ${error.message}`,
    );
    result.freeBytesAfter = result.freeBytesBefore;
    return result;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      result.kept += 1;
      continue;
    }
    if (!prefixes.some((prefix) => entry.name.startsWith(prefix))) {
      result.kept += 1;
      continue;
    }
    const path = join(tmpDir, entry.name);
    let mtimeMs;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch (error) {
      console.warn(`tmp-sweep (BUG-427): cannot stat ${path} — kept: ${error.message}`);
      result.failed.push(entry.name);
      continue;
    }
    if (now - mtimeMs < maxAgeMs) {
      result.kept += 1;
      continue;
    }
    try {
      rmSync(path, { recursive: true, force: true });
      result.removed.push(entry.name);
    } catch (error) {
      console.warn(`tmp-sweep (BUG-427): cannot remove ${path} — kept: ${error.message}`);
      result.failed.push(entry.name);
    }
  }
  result.freeBytesAfter = freeBytes(tmpDir);
  return result;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = tmpdir();
  const result = sweepTestTmp({ tmpDir: dir });
  console.log(
    `tmp-sweep (BUG-427): removed ${result.removed.length} stale test temp ` +
      `dir(s), kept ${result.kept}, failed ${result.failed.length}; ` +
      `${dir} free ${formatMB(result.freeBytesAfter)} ` +
      `(was ${formatMB(result.freeBytesBefore)})`,
  );
}
