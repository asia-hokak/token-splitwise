import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CI = ".github/workflows/ci.yml";
const GATE = "tests/scripts/gate.sh";
const CHECK = "bun run --cwd src/sdk check:generated";

// A contract edit without a regenerated SDK must fail the local gate, not only CI.
test(`${GATE} runs ${CI}'s generated-SDK check before it builds the server`, () => {
  const ci = readFileSync(resolve(ROOT, CI), "utf8");
  const gate = readFileSync(resolve(ROOT, GATE), "utf8");
  expect(ci.match(/^\s*bun run --cwd src\/sdk check:generated$/gm)).toHaveLength(1);
  const check = gate.match(/^\s*if .*! (bun run [^;>]+?)(?: >&2)?; then$/m);
  expect(check?.[1]).toBe(CHECK);
  expect(gate.indexOf(CHECK)).toBeLessThan(gate.indexOf("go build"));
});
