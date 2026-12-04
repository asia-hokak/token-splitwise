import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const DOCKERFILE = "deploy/Dockerfile";
const SMOKE = "tests/scripts/dashboard-csp-smoke.sh";

// The one `bun … --cwd <dir> build` command in the file, with <dir> reduced to its path in the repo.
function dashboardBuild(file: string, line: RegExp): string {
  const found = [...readFileSync(resolve(ROOT, file), "utf8").matchAll(line)].map((m) => m[1]);
  expect(found).toHaveLength(1);
  return found[0].replace(/--cwd\s+"?(?:\$worktree\/)?([^"\s]+)"?/, "--cwd $1");
}

// Vite's output differs under Node, so both must force Bun for the smoke to test the image's bytes.
test(`${SMOKE} builds the dashboard with ${DOCKERFILE}'s command, on Bun`, () => {
  const image = dashboardBuild(DOCKERFILE, /^RUN\s+(bun\s.*\s--cwd\s+\S+\s+build)\s*$/gm);
  const smoke = dashboardBuild(SMOKE, /^\s*(bun\s.*\s--cwd\s+\S+\s+build)(?:\s|$)/gm);
  expect(smoke).toBe(image);
  expect(image).toStartWith("bun --bun run ");
});
