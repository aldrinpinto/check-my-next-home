// Compose env wiring — the BUG-499 guard.
//
// The app container only sees the variables named in
// docker-compose.yml's app environment block (interpolated
// from the shell-sourced .env.local). A switch the code
// reads from process.env but the compose file never names
// can never be flipped: the container runs with it unset
// and the ruled default stands. That is exactly what
// happened to LONDON_PLANNING_ENABLED (BUG-499): the
// founder set it off in .env.local, the container was
// force-recreated, and the served report still showed the
// filed 46 proposals — printenv inside the container
// showed the variable absent.
//
// This suite pins the wiring for every env-read kill switch
// the app serves, so a missing line can never again reach
// CI unarmoured. It runs as part of `npm test`, and
// therefore as part of `npm run prepush`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const COMPOSE_PATH = join(ROOT, "docker-compose.yml");
const ENV_EXAMPLE_PATH = join(ROOT, ".env.example");

// The app service's environment block: everything between
// the `environment:` line under `app:` and the next
// 4-space key. A plain substring check on the whole file
// would also match a build arg or a db variable, so scope
// it to the block.
function appEnvironmentBlock(): string {
  const text = readFileSync(COMPOSE_PATH, "utf8");
  const lines = text.split("\n");
  const appIndex = lines.findIndex((line) => line === "  app:");
  expect(appIndex).toBeGreaterThanOrEqual(0);
  const envIndex = lines.findIndex(
    (line, index) => index > appIndex && line === "    environment:",
  );
  expect(envIndex).toBeGreaterThanOrEqual(0);
  const block: string[] = [];
  for (let i = envIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^    \S/.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

describe("compose env wiring (BUG-499)", () => {
  it("wires LONDON_PLANNING_ENABLED into the app container", () => {
    const block = appEnvironmentBlock();
    expect(block).toContain("LONDON_PLANNING_ENABLED: ${LONDON_PLANNING_ENABLED:-}");
  });

  it("documents LONDON_PLANNING_ENABLED in .env.example", () => {
    const example = readFileSync(ENV_EXAMPLE_PATH, "utf8");
    expect(example).toContain("LONDON_PLANNING_ENABLED=");
  });

  it("wires POSTIO_SUPPLEMENT_ENABLED into the app container (BUG-500)", () => {
    const block = appEnvironmentBlock();
    expect(block).toContain("POSTIO_SUPPLEMENT_ENABLED: ${POSTIO_SUPPLEMENT_ENABLED:-}");
  });

  it("documents POSTIO_SUPPLEMENT_ENABLED in .env.example (BUG-500)", () => {
    const example = readFileSync(ENV_EXAMPLE_PATH, "utf8");
    expect(example).toContain("POSTIO_SUPPLEMENT_ENABLED=");
  });
});
