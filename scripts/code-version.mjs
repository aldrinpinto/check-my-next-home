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
//   0. an existing valid `.code-version` file (BUG-492 —
//      kept as-is, never overwritten or deleted);
//   1. CMNH_CODE_VERSION in the environment (explicit);
//   2. `git rev-parse HEAD` in the checkout (dev, CI);
//   3. parsing .git/HEAD by hand (the Docker build image
//      carries the .git tree but no git binary).
// Step 0 exists because the Docker build context
// excludes .git (BUG-482), so inside the image none of
// steps 1–3 can resolve — no git binary, and no .git to
// parse. The deploy step writes the checkout's SHA to
// `.code-version` on the host before building instead,
// and the file rides into the image with COPY . .
// (`.code-version` is not in .dockerignore, and it is
// gitignored, so writing it never dirties the repo).
// Unresolvable is not an error: the file is left absent
// (an invalid one is removed) and the cache's deploy
// marker reads null — the graceful fallback, under which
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

// Write the build's code version to `.code-version`.
// BUG-492: a valid file already present is kept as-is —
// it is the deploy step's stamp (the checkout's SHA,
// written on the host before the Docker build, where no
// resolution path works). It wins over the env override
// too: the file is the explicit stamp for this build,
// and nothing else in the build can produce one. Only
// when the file is absent or invalid is the SHA resolved
// fresh (env, then git, then .git by hand, as in
// resolveCodeVersion). Returns the SHA written or kept,
// or null when nothing resolved.
export function writeCodeVersion({
  env = process.env,
  cwd = fileURLToPath(new URL("..", import.meta.url)),
  runGit = (command, options) => execSync(command, options),
} = {}) {
  const out = join(cwd, CODE_VERSION_FILE);
  try {
    const existing = readFileSync(out, "utf8").trim();
    if (SHA.test(existing)) return existing;
  } catch {
    // No file, or unreadable — resolve fresh below.
  }
  const sha = resolveCodeVersion({ env, cwd, runGit });
  if (sha) {
    writeFileSync(out, `${sha}\n`, "utf8");
    return sha;
  }
  rmSync(out, { force: true });
  console.warn("code-version: could not resolve a code version — the file is left absent");
  return null;
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  writeCodeVersion({ cwd: root });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
