import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_CONTENT, type RecordedRequest } from "../mocks/upstream";
import {
  BASE,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  call,
  createShare,
  friendsPair,
  getShare,
  listed,
  mockUpstream,
  must,
  nano,
  once,
  poll,
  randomHex,
  readSSE,
  url,
  usageEvents,
  type Json,
  type User,
} from "./helpers";

// Set only by tests/scripts/e2e-env.sh, which also points the server's fixed and default provider
// bases at the mock; without it these kinds would call their real APIs.
const TEST_BASE = process.env.TS_E2E_UPSTREAM_TEST_BASE_URL;
const M = (slug: string) => `e2e-subpx-${slug}`;
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

type Provider = { id: string; name: string; credential: string };

async function createProvider(owner: User, models: string[], fields: Json): Promise<Provider> {
  const credential = `mock-cred-${crypto.randomUUID()}`;
  const name = `e2e subpx ${randomHex(3)}`;
  const body = { display_name: name, credential, models, visibility: "friends", ...fields };
  const created = must(await call("POST", "/providers", { session: owner.session, body }), 201, `create ${fields.kind}`);
  return { id: created.id, name, credential };
}

async function copilot(owner: User, model: string, wire = "chat_completions"): Promise<Provider> {
  const mock = await mockUpstream();
  return createProvider(owner, [model], {
    kind: "github_copilot",
    credential_type: "oauth",
    subscription: true,
    base_url: mock.url,
    wire_apis: { [model]: wire },
  });
}

async function codex(owner: User, models: string[], expiresAt = FUTURE, accountId = `e2e-account-${randomHex()}`) {
  const mock = await mockUpstream();
  const p = await createProvider(owner, models, {
    kind: "chatgpt_codex",
    credential_type: "oauth",
    subscription: true,
    base_url: mock.url,
    credential_expires_at: expiresAt,
    credential_account_id: accountId,
  });
  return { ...p, accountId };
}

async function upstreamCalls(credential: string): Promise<RecordedRequest[]> {
  const mock = await mockUpstream();
  return mock.requests.filter((r) => r.headers.authorization === `Bearer ${credential}` || r.headers["x-api-key"] === credential);
}

async function lastCall(credential: string): Promise<RecordedRequest> {
  const calls = await upstreamCalls(credential);
  if (calls.length === 0) throw new Error("the mock upstream received no request with this provider's credential");
  return calls.at(-1)!;
}

function proxy(key: string, model: string, extra: Json = {}) {
  return call("POST", "/v1/chat/completions", { key, body: { model, messages: [{ role: "user", content: "e2e ping" }], ...extra } });
}

async function proxyStream(key: string, model: string) {
  const res = await fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "e2e ping" }] }),
    signal: AbortSignal.timeout(30_000),
  });
  expect(res.status).toBe(200);
  const stream = await readSSE(res);
  expect(stream.error).toBeUndefined();
  expect(stream.done).toBe(true);
  return stream.data.map((d) => JSON.parse(d)).map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
}

function expectCompletion(res: { status: number; text: string; body: Json }) {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${res.text.slice(0, 300)}`);
  expect(res.body.object).toBe("chat.completion");
  expect(res.body.choices[0].message.content).toBe(DEFAULT_CONTENT);
  expect(res.body.usage.prompt_tokens).toBeGreaterThan(0);
}

async function credentialNotices(owner: User, providerId: string): Promise<Json[]> {
  return (await listed(owner, "/notifications"))
    .filter((n) => n.kind === "provider_credential_problem")
    .map((n) => ({ title: n.title, body: n.body, subject: n.subject }))
    .filter((n) => n.subject?.id === providerId);
}

async function expectNotices(owner: User, p: Provider, bodies: string[]): Promise<void> {
  await poll(`${bodies.length} credential notices`, () => credentialNotices(owner, p.id), (n) => n.length >= bodies.length);
  await Bun.sleep(QUIET_MS);
  expect(await credentialNotices(owner, p.id)).toEqual(
    bodies.map((body) => ({ title: "Provider needs attention", body, subject: { type: "provider", id: p.id } })),
  );
}

describe.skipIf(!BASE || !TEST_BASE)("subscription providers through the proxy", () => {
  // Refuse before any chat if the server did not start with the mock as its test base.
  const ready = once(async () => {
    const log = readFileSync(process.env.TS_E2E_SERVER_LOG ?? "", "utf8");
    if (!log.includes('"variable":"TS_UPSTREAM_TEST_BASE_URL"') || !log.includes(`"base_url":"${TEST_BASE}"`)) {
      throw new Error("the server log does not show TS_UPSTREAM_TEST_BASE_URL pointing at the mock; refusing to call fixed-base providers");
    }
    return friendsPair();
  });

  test.each([
    ["chat_completions", "/chat/completions", "max_tokens"],
    ["responses", "/responses", "max_output_tokens"],
    ["anthropic_messages", "/v1/messages", "max_tokens"],
  ])(
    "GitHub Copilot model on %s is called at {base_url}%s with a bearer token and OpenCode's headers",
    async (wire, path, capField) => {
      const { lender } = await ready();
      const model = M(`copilot-${wire}`);
      const p = await copilot(lender, model, wire);

      expectCompletion(await proxy(lender.key, `${p.id}/${model}`, { max_completion_tokens: 50 }));
      const plain = await lastCall(p.credential);
      expect(await proxyStream(lender.key, `${p.id}/${model}`)).toBe(DEFAULT_CONTENT);
      const streamed = await lastCall(p.credential);

      for (const up of [plain, streamed]) {
        expect(up.path).toBe(path);
        expect(up.headers).toMatchObject({
          authorization: `Bearer ${p.credential}`,
          "openai-intent": "conversation-edits",
          "x-github-api-version": "2026-08-01",
          "x-initiator": "user",
          "user-agent": "token-splitwise",
        });
        expect(up.headers).not.toHaveProperty("x-api-key");
        expect(up.headers).not.toHaveProperty("content-encoding");
        if (wire === "anthropic_messages") expect(up.headers["anthropic-version"]).toBe("2023-06-01");
        expect(up.body).not.toHaveProperty("max_completion_tokens");
      }
      expect((plain.body as Json)[capField]).toBe(50);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "ChatGPT Codex is called at {base_url}/responses with the account id and no output limit, always streamed and zstd-encoded",
    async () => {
      const { lender } = await ready();
      const p = await codex(lender, [M("codex")]);
      const model = `${p.id}/${M("codex")}`;

      expectCompletion(await proxy(lender.key, model, { max_tokens: 50 }));
      const plain = await lastCall(p.credential);
      expect(await proxyStream(lender.key, model)).toBe(DEFAULT_CONTENT);
      const streamed = await lastCall(p.credential);

      for (const up of [plain, streamed]) {
        expect(up.path).toBe("/responses");
        expect(up.headers).toMatchObject({
          authorization: `Bearer ${p.credential}`,
          "chatgpt-account-id": p.accountId,
          originator: "opencode",
          "x-codex-beta-features": "remote_compaction_v2",
        });
        expect(up.body).toMatchObject({ model: M("codex"), store: false, input: [{ type: "message", role: "user", content: "e2e ping" }] });
        for (const field of ["max_output_tokens", "max_tokens", "max_completion_tokens"]) expect(up.body).not.toHaveProperty(field);
      }
      expect(streamed.body).toMatchObject({ stream: true });
      expect(plain.body).toMatchObject({ stream: true });
      for (const up of [plain, streamed]) expect(up.headers["content-encoding"]).toBe("zstd");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a Codex request body over 1 MiB arrives whole through zstd and is answered as usual",
    async () => {
      const { lender } = await ready();
      const p = await codex(lender, [M("codex-large")]);
      const content = "x".repeat((1 << 20) + 1024);

      expectCompletion(await proxy(lender.key, `${p.id}/${M("codex-large")}`, { messages: [{ role: "user", content }] }));
      const up = await lastCall(p.credential);
      expect(up.headers["content-encoding"]).toBe("zstd");
      expect(up.body).toMatchObject({ model: M("codex-large"), stream: true, input: [{ type: "message", role: "user", content }] });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a Codex stream that fails for a non-stream client is the same 502 upstream_error as a failed response",
    async () => {
      const { lender } = await ready();
      const mock = await mockUpstream();
      const p = await codex(lender, [M("codex-cut"), M("codex-500")]);
      mock.setScenario(M("codex-cut"), { endAfterChunks: 1 });
      mock.setScenario(M("codex-500"), { status: 500 });

      const cut = await proxy(lender.key, `${p.id}/${M("codex-cut")}`);
      const failed = await proxy(lender.key, `${p.id}/${M("codex-500")}`);
      expect([cut.status, cut.headers.get("content-type")]).toEqual([502, "application/json"]);
      expect(cut.body.error.code).toBe("upstream_error");
      expect(cut.body).toEqual(failed.body);
      expect((await lastCall(p.credential)).body).toMatchObject({ stream: true });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a long Codex answer reaches a non-stream client whole, though its stream passes 10 MiB",
    async () => {
      const { lender } = await ready();
      const mock = await mockUpstream();
      const p = await codex(lender, [M("codex-long")]);
      // One delta event of about 140 bytes per token: some 14 MB of stream for 400 KB of text.
      const tokens = 100_000;
      const content = " tok".repeat(tokens);
      mock.setScenario(M("codex-long"), { content, usage: { prompt_tokens: 10, completion_tokens: tokens } });

      const res = await proxy(lender.key, `${p.id}/${M("codex-long")}`);
      if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${res.text.slice(0, 300)}`);
      expect(res.body.choices[0].message.content).toBe(content);
      expect(res.body.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: tokens });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an expired Codex sign-in is 502 credential_expired with nothing sent or spent, and its owner hears once",
    async () => {
      const { lender, borrower } = await ready();
      // Inside the server's 5-minute allowance for a past expiry, so it is stored but already passed.
      const p = await codex(lender, [M("codex-expired")], new Date(Date.now() - 60_000).toISOString());
      const share = await createShare(lender, p.id, borrower, { models: [M("codex-expired")], request_limit: 5 });

      for (let i = 0; i < 2; i++) {
        const res = await proxy(borrower.key, `${share.id}/${M("codex-expired")}`);
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe("credential_expired");
        expect(res.headers.get("x-should-retry")).toBe("false");
      }

      expect(await upstreamCalls(p.credential)).toEqual([]);
      expect((await usageEvents(borrower)).filter((e) => e.share_id === share.id)).toEqual([]);
      const after = await getShare(lender, share.id);
      expect([after.requests_used, nano(after.spent)]).toEqual([0, 0n]);
      await expectNotices(lender, p, [`${p.name}'s sign-in expired. Open OpenCode to renew it.`]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a 401 is credential_rejected; its owner hears once for two failures, and again after a new credential",
    async () => {
      const { lender, borrower } = await ready();
      const mock = await mockUpstream();
      const p = await copilot(lender, M("rejected"));
      const share = await createShare(lender, p.id, borrower, { models: [M("rejected")], request_limit: 10 });
      mock.setScenario(M("rejected"), { status: 401 });
      const rejected = async () => {
        const res = await proxy(borrower.key, `${share.id}/${M("rejected")}`);
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe("credential_rejected");
        expect(res.headers.get("x-should-retry")).toBe("false");
      };
      const refused = `${p.name} refused its stored credential. Re-enter or reconnect it.`;

      await rejected();
      await rejected();
      await expectNotices(lender, p, [refused]);

      const credential = `mock-cred-${crypto.randomUUID()}`;
      must(await call("PATCH", `/providers/${p.id}`, { session: lender.session, body: { credential } }), 200, "replace the credential");
      await rejected();
      expect(await upstreamCalls(credential)).toHaveLength(1);
      await expectNotices(lender, p, [refused, refused]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a 403 is a final upstream_error on every wire API, streamed or not, and its owner hears nothing; a 401 after it still notifies",
    async () => {
      const { lender, borrower } = await ready();
      const mock = await mockUpstream();
      const model = M("forbidden");
      const providers = [
        await copilot(lender, model, "chat_completions"),
        await copilot(lender, model, "responses"),
        await copilot(lender, model, "anthropic_messages"),
        await codex(lender, [model]),
      ];
      mock.setScenario(model, { status: 403 });
      const shares: Json[] = [];
      for (const p of providers) {
        const share = await createShare(lender, p.id, borrower, { models: [model], request_limit: 10 });
        shares.push(share);
        for (const stream of [false, true]) {
          const res = await proxy(borrower.key, `${share.id}/${model}`, { stream });
          expect(res.status).toBe(502);
          expect(res.body.error.code).toBe("upstream_error");
          expect(res.headers.get("x-should-retry")).toBe("false");
        }
        expect(await upstreamCalls(p.credential)).toHaveLength(2);
        expect(nano((await getShare(lender, share.id)).spent)).toBe(0n);
      }
      await Bun.sleep(QUIET_MS);
      for (const p of providers) expect(await credentialNotices(lender, p.id)).toEqual([]);

      mock.setScenario(model, { status: 401 });
      const res = await proxy(borrower.key, `${shares[0].id}/${model}`);
      expect(res.body.error.code).toBe("credential_rejected");
      await expectNotices(lender, providers[0], [`${providers[0].name} refused its stored credential. Re-enter or reconnect it.`]);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["chat_completions", "/openai/v1/chat/completions", "max_tokens"],
    ["responses", "/openai/v1/responses", "max_output_tokens"],
    ["anthropic_messages", "/anthropic/v1/messages", "max_tokens"],
  ])(
    "OpenCode Go model on %s is called at {fixed base}%s",
    async (wire, path, capField) => {
      const { lender } = await ready();
      const model = M(`go-${wire}`);
      const p = await createProvider(lender, [model], { kind: "opencode_go", subscription: true, wire_apis: { [model]: wire } });

      expectCompletion(await proxy(lender.key, `${p.id}/${model}`, { max_tokens: 40 }));
      expect(await proxyStream(lender.key, `${p.id}/${model}`)).toBe(DEFAULT_CONTENT);

      const up = await lastCall(p.credential);
      expect(up.path).toBe(path);
      expect(up.headers).not.toHaveProperty("content-encoding");
      expect((up.body as Json)[capField]).toBeGreaterThan(0);
      if (wire === "anthropic_messages") {
        expect(up.headers).toMatchObject({ "x-api-key": p.credential, "anthropic-version": "2023-06-01" });
        expect(up.headers).not.toHaveProperty("authorization");
      } else {
        expect(up.headers.authorization).toBe(`Bearer ${p.credential}`);
        expect(up.headers).not.toHaveProperty("x-api-key");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Anthropic is called at {fixed base}/messages with its key header, streamed or not",
    async () => {
      const { lender } = await ready();
      const model = M("anthropic");
      const p = await createProvider(lender, [model], { kind: "anthropic" });

      expectCompletion(await proxy(lender.key, `${p.id}/${model}`));
      expect(await proxyStream(lender.key, `${p.id}/${model}`)).toBe(DEFAULT_CONTENT);

      const calls = await upstreamCalls(p.credential);
      expect(calls.map((c) => [c.path, (c.body as Json).stream === true])).toEqual([
        ["/messages", false],
        ["/messages", true],
      ]);
      for (const up of calls) {
        expect(up.headers).toMatchObject({ "x-api-key": p.credential, "anthropic-version": "2023-06-01" });
        expect(up.headers).not.toHaveProperty("authorization");
        expect(up.headers).not.toHaveProperty("content-encoding");
      }
    },
    TEST_TIMEOUT_MS,
  );
});
