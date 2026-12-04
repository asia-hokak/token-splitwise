import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
// Points every fixed provider base at a mock; a deployment that set it would never reach a real provider.
const TEST_ONLY = "TS_UPSTREAM_TEST_BASE_URL";

function deployFiles(): string[] {
  const scan = (pattern: string) => [...new Bun.Glob(pattern).scanSync({ cwd: ROOT, absolute: true, dot: true })];
  const compose = scan("**/*compose*.{yml,yaml}").filter((f) => !/(^|\/)(node_modules|tmp)\//.test(relative(ROOT, f)));
  return [...new Set([...scan("deploy/**"), ...scan(".env.example"), ...compose])].sort();
}

test(`no deploy file, .env.example or compose file mentions ${TEST_ONLY}`, () => {
  const files = deployFiles();
  expect(files.map((f) => relative(ROOT, f))).toContain("deploy/compose.yaml");
  expect(files.map((f) => relative(ROOT, f))).toContain(".env.example");
  expect(files.filter((f) => readFileSync(f, "utf8").includes(TEST_ONLY)).map((f) => relative(ROOT, f))).toEqual([]);
});
