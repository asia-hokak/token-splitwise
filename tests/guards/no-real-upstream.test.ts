import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const TESTS = resolve(import.meta.dir, "..");
const REAL_KIND = /\bkind["'`]?\s*[:=]\s*(["'`])(openai|anthropic|github_copilot|chatgpt_codex|opencode_go)\1/;
const CHAT = /\/chat\/completions/;
const LOCAL_IMPORT = /(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/g;

// These import a helper that creates a real kind, but never call it; their own lines are still checked.
const IMPORTS_REAL_KIND_UNUSED: Record<string, string> = {
  "security/auth-boundaries.test.ts": "chats only with a session token, rejected 401 before any provider is chosen",
  "security/log-redaction.test.ts": "chats only through its own openai_compatible provider on the mock upstream",
  "security/proxy.test.ts": "chats only through its own openai_compatible provider on the mock upstream",
  "security/rebinding.test.ts": "chats only through its own openai_compatible provider on the DNS stub",
};

// These create a real kind and chat, but only when tests/scripts/e2e-env.sh sent every fixed and
// default provider base to the mock upstream (TS_E2E_UPSTREAM_TEST_BASE_URL).
const GATED_ON_TEST_BASE: Record<string, string> = {
  "e2e/subscription-proxy.test.ts": "skips without TS_E2E_UPSTREAM_TEST_BASE_URL and checks the server log before any chat",
  "integration/contract/conformance.test.ts":
    "its one github_copilot provider has a stored base_url on the mock, and its test fails without TS_E2E_UPSTREAM_TEST_BASE_URL",
};
const GATE = "process.env.TS_E2E_UPSTREAM_TEST_BASE_URL";

const files = new Set([...new Bun.Glob("**/*.ts").scanSync({ cwd: TESTS, absolute: true })]);

function scan(file: string) {
  // A comment may name the chat path, as tests/security/helpers.ts does.
  const src = readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, "");
  const imports = [...src.matchAll(LOCAL_IMPORT)]
    .map((m) => resolve(dirname(file), m[1].endsWith(".ts") ? m[1] : `${m[1]}.ts`))
    .filter((path) => files.has(path));
  return { real: REAL_KIND.test(src), chat: CHAT.test(src), imports };
}

const scans = new Map([...files].map((file) => [file, scan(file)]));

function reaches(file: string, key: "real" | "chat", seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  const s = scans.get(file)!;
  return s[key] || s.imports.some((i) => reaches(i, key, seen));
}

function canChatToRealUpstream(file: string): boolean {
  if (relative(TESTS, file) in GATED_ON_TEST_BASE) return false;
  const real = relative(TESTS, file) in IMPORTS_REAL_KIND_UNUSED ? scans.get(file)!.real : reaches(file, "real");
  return real && reaches(file, "chat");
}

test("every file gated on the test base still reads the gate", () => {
  const ungated = Object.keys(GATED_ON_TEST_BASE).filter((f) => !readFileSync(resolve(TESTS, f), "utf8").includes(GATE));
  expect(ungated).toEqual([]);
});

test("no tests file both creates a provider of a kind with a real default base and sends chat", () => {
  expect([...files].filter(canChatToRealUpstream).map((file) => relative(TESTS, file))).toEqual([]);
});
