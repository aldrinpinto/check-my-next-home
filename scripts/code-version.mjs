// The deployed code version (BUG-457): the git commit
// SHA of the checkout the serving image was built from.
// The district bundle cache carries it in its version
// vector, so a code change invalidates cached district
// bundles automatically — no manual cache clear after a
// deploy.
//
// Run at the start of `npm run build` (package.json):
// it resolves the SHA and writes it to `.code-version`
// beside the repo root. The serving code reads that file
// (or the CMNH_CODE_VERSION env override) at version
// time. Resolution, in order:
//   1. CMNH_CODE_VERSION in the environment (explicit);
//   2. `git rev-parse HEAD` in the checkout (dev, CI);
//   3. parsing .git/HEAD by hand (the Docker build image
//      carries the .git tree but no git binary).
// Unresolvable is not an error: the file is left absent
// (a stale one is removed) and the cache's deploy marker
// reads null — the graceful fallback, under which
// entries compare exactly as before. Never fails the
// build.

import { execSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CODE_VERSION_FILE = ".code-version";

const SHA = /^[0-9a-f]{40}$/;

function fromGitDir(gitDir) {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    if (SHA.test(head)) return head;
    const ref = head.startsWith("ref:") ? head.slice(4).trim() : null;
    if (!ref) return null;
    const refFile = join(gitDir, ref);
    if (existsSync(refFile)) {
      const sha = readFileSync(refFile, "utf8").trim();
      if (SHA.test(sha)) return sha;
    }
    const packed = join(gitDir, "packed-refs");
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, "utf8").split("\n")) {
        const [sha, name] = line.trim().split(/\s+/);
        if (name === ref && SHA.test(sha ?? "")) return sha;
      }
    }
  } catch {
    // Unreadable .git — fall through to null.
  }
  return null;
}

export function resolveCodeVersion({
  env = process.env,
  cwd = fileURLToPath(new URL("..", import.meta.url)),
  runGit = (command, options) => execSync(command, options),
} = {}) {
  const explicit = (env.CMNH_CODE_VERSION ?? "").trim();
  if (explicit) return explicit;
  try {
    const sha = runGit("git rev-parse HEAD", {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (SHA.test(sha)) return sha;
  } catch {
    // No git binary, or not a checkout — try the files.
  }
  return fromGitDir(join(cwd, ".git"));
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const out = join(root, CODE_VERSION_FILE);
  const sha = resolveCodeVersion({ cwd: root });
  if (sha) {
    writeFileSync(out, `${sha}\n`, "utf8");
  } else {
    rmSync(out, { force: true });
    console.warn("code-version: could not resolve a code version — the file is left absent");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
