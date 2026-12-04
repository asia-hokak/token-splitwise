import { describe, expect, test } from "bun:test";
import {
  BASE,
  type Json,
  TEST_TIMEOUT_MS,
  type User,
  call,
  friendsPair,
  mockUpstream,
  must,
  newUser,
  randomHex,
} from "./helpers";

const MODELS = ["sub-model-a", "sub-model-b"];

function inOneHour(): string {
  return new Date(Date.now() + 3_600_000).toISOString();
}

function body(kind: string, fields: Json = {}): Json {
  const base: Json = {
    kind,
    display_name: `e2e ${kind} ${randomHex(3)}`,
    credential: `mock-cred-${crypto.randomUUID()}`,
    models: MODELS,
    visibility: "friends",
    subscription: true,
  };
  if (kind === "github_copilot") {
    Object.assign(base, { credential_type: "oauth", wire_apis: { "sub-model-a": "chat_completions", "sub-model-b": "anthropic_messages" } });
  }
  if (kind === "chatgpt_codex") {
    Object.assign(base, { credential_type: "oauth", credential_expires_at: inOneHour(), credential_account_id: crypto.randomUUID() });
  }
  if (kind === "opencode_go") base.wire_apis = { "sub-model-a": "anthropic_messages", "sub-model-b": "responses" };
  return { ...base, ...fields };
}

async function create(owner: User, kind: string, fields: Json = {}) {
  return call("POST", "/providers", { session: owner.session, body: body(kind, fields) });
}

function expectInvalid(res: { status: number; body: Json; text: string }, field: string): void {
  expect(res.status, res.text).toBe(400);
  expect(res.body.error.code).toBe("validation_failed");
  expect(Object.keys(res.body.error.fields)).toContain(field);
}

describe.skipIf(!BASE)("subscription providers", () => {
  test(
    "each kind is created with its credential type and only the fields that apply",
    async () => {
      const owner = await newUser();
      const copilot = must(await create(owner, "github_copilot"), 201, "copilot");
      const codex = must(await create(owner, "chatgpt_codex"), 201, "codex");
      const go = must(await create(owner, "opencode_go"), 201, "go");

      expect(copilot.credential_type).toBe("oauth");
      expect(copilot.wire_apis).toEqual({ "sub-model-a": "chat_completions", "sub-model-b": "anthropic_messages" });
      expect(Object.keys(copilot)).not.toContain("credential_expires_at");

      expect(codex.credential_type).toBe("oauth");
      expect(Date.parse(codex.credential_expires_at)).toBeGreaterThan(Date.now());
      expect(Object.keys(codex)).not.toContain("credential_account_id");
      expect(Object.keys(codex)).not.toContain("wire_apis");

      expect(go.credential_type).toBe("api_key");
      expect(go.wire_apis).toEqual({ "sub-model-a": "anthropic_messages", "sub-model-b": "responses" });
      expect(Object.keys(go)).not.toContain("credential_expires_at");
      expect(Object.keys(go)).not.toContain("base_url");

      const listed = must(await call("GET", "/providers?limit=100", { session: owner.session }), 200, "list");
      for (const p of listed.items) expect(p.credential_type).toBeDefined();
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["copilot with an api key", "github_copilot", { credential_type: "api_key" }, "credential_type"],
    ["codex without a credential type", "chatgpt_codex", { credential_type: undefined }, "credential_type"],
    ["go with oauth", "opencode_go", { credential_type: "oauth" }, "credential_type"],
    ["openai with oauth", "openai", { subscription: false, credential_type: "oauth" }, "credential_type"],
    ["copilot not a subscription", "github_copilot", { subscription: false }, "subscription"],
    ["codex without an expiry", "chatgpt_codex", { credential_expires_at: undefined }, "credential_expires_at"],
    ["copilot with an expiry", "github_copilot", { credential_expires_at: inOneHour() }, "credential_expires_at"],
    ["codex without an account id", "chatgpt_codex", { credential_account_id: undefined }, "credential_account_id"],
    ["openai with an account id", "openai", { subscription: false, credential_account_id: "a" }, "credential_account_id"],
    ["go without wire apis", "opencode_go", { wire_apis: undefined }, "wire_apis"],
    ["go with a model missing", "opencode_go", { wire_apis: { "sub-model-a": "responses" } }, "wire_apis"],
    ["go with an unknown wire api", "opencode_go", { wire_apis: { "sub-model-a": "responses", "sub-model-b": "x" } }, "wire_apis"],
    ["copilot without wire apis", "github_copilot", { wire_apis: undefined }, "wire_apis"],
    ["copilot with mismatched ids", "github_copilot", { wire_apis: { "sub-model-a": "responses", "sub-model-c": "responses" } }, "wire_apis"],
    ["codex with wire apis", "chatgpt_codex", { wire_apis: { "sub-model-a": "responses", "sub-model-b": "responses" } }, "wire_apis"],
    ["go with a base url", "opencode_go", { base_url: "https://opencode.ai/inference/go" }, "base_url"],
    ["copilot on another host", "github_copilot", { base_url: "https://example.com" }, "base_url"],
    ["copilot on the bare domain", "github_copilot", { base_url: "https://githubcopilot.com" }, "base_url"],
    ["copilot over http", "github_copilot", { base_url: "http://api.githubcopilot.com" }, "base_url"],
    ["codex on a subdomain", "chatgpt_codex", { base_url: "https://api.chatgpt.com" }, "base_url"],
    ["codex on another port", "chatgpt_codex", { base_url: "https://chatgpt.com:8443" }, "base_url"],
  ])("create refuses %s", async (_name, kind, fields, field) => {
    expectInvalid(await create(await newUser(), kind, fields), field);
  });

  test.each([
    [0, 400],
    [1, 201],
    [256, 201],
    [257, 400],
  ])("a %i-character credential_account_id is answered %i", async (length, status) => {
    const res = await create(await newUser(), "chatgpt_codex", { credential_account_id: "a".repeat(length) });
    expect(res.status, res.text).toBe(status);
    if (status === 400) expectInvalid(res, "credential_account_id");
  });

  test(
    "copilot and codex accept the allow-listed mock upstream as base_url",
    async () => {
      const owner = await newUser();
      const mock = await mockUpstream();
      for (const kind of ["github_copilot", "chatgpt_codex"]) {
        const p = must(await create(owner, kind, { base_url: `${mock.url}/v1` }), 201, kind);
        expect(p.base_url).toBe(`${mock.url}/v1`);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "PATCH follows each kind's rules",
    async () => {
      const owner = await newUser();
      const codex = must(await create(owner, "chatgpt_codex"), 201, "codex");
      const go = must(await create(owner, "opencode_go"), 201, "go");
      const copilot = must(await create(owner, "github_copilot"), 201, "copilot");
      const patch = (id: string, b: Json) => call("PATCH", `/providers/${id}`, { session: owner.session, body: b });
      const token = () => `mock-cred-${crypto.randomUUID()}`;

      expectInvalid(await patch(codex.id, { credential: token() }), "credential_expires_at");
      expectInvalid(await patch(codex.id, { credential_expires_at: inOneHour() }), "credential_expires_at");
      expectInvalid(await patch(codex.id, { credential_account_id: "a" }), "credential_account_id");
      expectInvalid(await patch(codex.id, { credential: token(), credential_expires_at: inOneHour(), credential_account_id: "a".repeat(257) }), "credential_account_id");
      expectInvalid(await patch(copilot.id, { credential: token(), credential_expires_at: inOneHour() }), "credential_expires_at");
      expectInvalid(await patch(copilot.id, { subscription: false }), "subscription");
      expectInvalid(await patch(go.id, { models: ["sub-model-a"] }), "wire_apis");
      expectInvalid(await patch(copilot.id, { models: ["sub-model-a"] }), "wire_apis");
      expectInvalid(await patch(copilot.id, { models: ["sub-model-a"], wire_apis: { "sub-model-b": "responses" } }), "wire_apis");
      expectInvalid(await patch(go.id, { wire_apis: { "sub-model-a": "responses", "sub-model-b": "responses" } }), "wire_apis");
      expectInvalid(await patch(go.id, { models: ["sub-model-a"], wire_apis: { "sub-model-b": "responses" } }), "wire_apis");

      const later = new Date(Date.now() + 7_200_000).toISOString();
      const renewed = must(await patch(codex.id, { credential: token(), credential_expires_at: later }), 200, "codex renewal");
      expect(Date.parse(renewed.credential_expires_at)).toBe(Date.parse(later));
      must(await patch(codex.id, { credential: token(), credential_expires_at: later, credential_account_id: crypto.randomUUID() }), 200, "codex account");
      must(await patch(copilot.id, { credential: token() }), 200, "copilot token");
      const regrouped = must(
        await patch(go.id, { models: ["sub-model-a", "sub-model-c"], wire_apis: { "sub-model-a": "chat_completions", "sub-model-c": "responses" } }),
        200,
        "go models",
      );
      expect(regrouped.wire_apis).toEqual({ "sub-model-a": "chat_completions", "sub-model-c": "responses" });
      const copilotModels = must(
        await patch(copilot.id, { models: ["sub-model-a"], wire_apis: { "sub-model-a": "responses" } }),
        200,
        "copilot models",
      );
      expect(copilotModels.wire_apis).toEqual({ "sub-model-a": "responses" });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share of a codex provider cannot cap output tokens",
    async () => {
      const pair = await friendsPair();
      const codex = must(await create(pair.lender, "chatgpt_codex"), 201, "codex");
      const share = (terms: Json) =>
        call("POST", "/shares", {
          session: pair.lender.session,
          headers: { "idempotency-key": crypto.randomUUID() },
          body: { provider_id: codex.id, grantee: { type: "user", id: pair.borrower.id }, approval_mode: "auto", ends_at: inOneHour(), models: [MODELS[0]], ...terms },
        });
      expectInvalid(await share({ max_output_tokens: 100 }), "max_output_tokens");
      const created = must(await share({}), 201, "uncapped share");
      expectInvalid(
        await call("PATCH", `/shares/${created.id}`, { session: pair.lender.session, body: { max_output_tokens: 100 } }),
        "max_output_tokens",
      );
    },
    TEST_TIMEOUT_MS,
  );
});
