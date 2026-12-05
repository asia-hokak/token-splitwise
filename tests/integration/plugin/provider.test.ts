import { describe, expect, test } from "bun:test";
import { type ModelInfo, type PluginContext, type ProviderInfo, setupProvider } from "../../../src/opencode-plugin/src/server";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  createShare,
  expectStreamError,
  friendsPair,
  lend,
  mockUpstream,
  must,
  nano,
  readSSE,
  resolvedUsageEvent,
  upstreamCalls,
  usageIds,
  within,
  type Json,
  type ShareTerms,
} from "../../e2e/helpers";

// tests/fixtures/rate-card.sql: input 1000 + output 2000 nano-USD per token.
const USAGE = { prompt_tokens: 120, completion_tokens: 30 };
const COST_NANO = 120n * 1000n + 30n * 2000n;

// A borrower's models come from the borrowed provider, the user's own from token-splitwise.
async function addedProvider(apiKey: string, id = "token-splitwise-borrowed") {
  const added: { info: ProviderInfo; models: readonly ModelInfo[] }[] = [];
  const modelRequests: ((event: { headers: Record<string, string> }) => void)[] = [];
  const ctx: PluginContext = {
    options: {},
    session: { hook: async (_name, callback) => (modelRequests.push(callback), { dispose: async () => {} }) },
    provider: { transform: async (edit) => edit({ add: (input) => void added.push(input) }), reload: async () => {} },
    rpc: { register: async () => {} },
  };
  const stopRefreshing = await setupProvider(ctx, { TOKEN_SPLITWISE_URL: BASE, TOKEN_SPLITWISE_API_KEY: apiKey }, fetch);
  stopRefreshing?.();
  const provider = added.find(({ info }) => info.id === id);
  expect(provider).toBeDefined();
  const headers: Record<string, string> = { "content-type": "application/json" };
  modelRequests.forEach((hook) => hook({ headers }));
  return { ...provider!, headers };
}

async function chatViaPlugin(slug: string, terms: Partial<ShareTerms> = {}) {
  const model = `plugin-stop-${slug}`;
  const pair = await friendsPair();
  const lent = await lend(pair, [model], { models: [model], ...terms });
  const { info, models, headers } = await addedProvider(pair.borrower.key);
  const send = (stream = false) =>
    fetch(`${info.settings.baseURL}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: models[0]!.id, stream, messages: [{ role: "user", content: "plugin ping" }] }),
      signal: AbortSignal.timeout(15_000),
    });
  const revoke = async () => must(await call("POST", `/shares/${lent.share.id}/revoke`, { session: pair.lender.session }), 200, "revoke share");
  const upstream = async () => upstreamCalls(await mockUpstream(), lent.credential).length;
  return { model, send, revoke, upstream };
}

async function expectRefused(res: Response, status: number, code: string, retry: "false" | null): Promise<void> {
  const body: Json = await res.json();
  expect({ status: res.status, code: body.error?.code, retry: res.headers.get("x-should-retry") }).toEqual({ status, code, retry });
  expect(body.error.message).toMatch(/\S/);
}

describe.skipIf(!BASE)("the plugin's provider against the server", () => {
  test(
    "lists a direct share as <share_id>/<model> named after the lender and the lender's provider as theirs, and a chat through the share reaches the lender's upstream and is billed exactly",
    async () => {
      const mock = await mockUpstream();
      const marker = `plugin-provider-${crypto.randomUUID()}`;
      mock.setScenario(PRICED_MODEL, { content: marker, usage: USAGE });
      const pair = await friendsPair();
      const { share, credential, provider } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const borrower = pair.borrower;

      const { info, models, headers } = await addedProvider(borrower.key);
      expect(info.settings.baseURL).toBe(`${BASE}/v1`);
      expect(models.map((m) => [m.id, m.name])).toEqual([
        [`${share.id}/${PRICED_MODEL}`, `${PRICED_MODEL} · ${pair.lender.handle}'s ${provider.display_name}`],
      ]);
      const lenders = await addedProvider(pair.lender.key, "token-splitwise");
      expect(lenders.models.map((m) => [m.id, m.name])).toEqual([
        [`${provider.id}/${PRICED_MODEL}`, `${PRICED_MODEL} · Your ${provider.display_name}`],
      ]);

      const seen = await usageIds(borrower);
      const res = await fetch(`${info.settings.baseURL}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: models[0]!.id, messages: [{ role: "user", content: "plugin ping" }] }),
        signal: AbortSignal.timeout(15_000),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).choices[0].message.content).toBe(marker);
      const calls = upstreamCalls(mock, credential);
      expect(calls).toHaveLength(1);
      expect((calls[0]!.body as { model: string }).model).toBe(PRICED_MODEL);

      const usage = await resolvedUsageEvent(borrower, seen, PRICED_MODEL);
      expect(usage.share_id).toBe(share.id);
      expect(nano(usage.cost)).toBe(COST_NANO);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "names the models of two shares of one provider apart by end date from the model list, and a chat through each is billed to its own share",
    async () => {
      const mock = await mockUpstream();
      mock.setScenario(PRICED_MODEL, { content: "twin", usage: USAGE });
      const pair = await friendsPair();
      const { share: first, provider } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const second = await createShare(pair.lender, provider.id, pair.borrower, {
        models: [PRICED_MODEL],
        ends_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      });
      const name = (share: Json) =>
        `${PRICED_MODEL} · ${pair.lender.handle}'s ${provider.display_name} · until ${new Date(share.terms.ends_at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

      const { info, models, headers } = await addedProvider(pair.borrower.key);
      expect(models.map((m) => [m.id, m.name]).sort()).toEqual(
        [
          [`${first.id}/${PRICED_MODEL}`, name(first)],
          [`${second.id}/${PRICED_MODEL}`, name(second)],
        ].sort(),
      );

      for (const share of [first, second]) {
        const seen = await usageIds(pair.borrower);
        const res = await fetch(`${info.settings.baseURL}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: `${share.id}/${PRICED_MODEL}`, messages: [{ role: "user", content: "plugin ping" }] }),
          signal: AbortSignal.timeout(15_000),
        });
        expect(res.status).toBe(200);
        expect((await resolvedUsageEvent(pair.borrower, seen, PRICED_MODEL)).share_id).toBe(share.id);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share whose request limit is used up is 402 limit_exhausted with x-should-retry false and reaches no upstream",
    async () => {
      const c = await chatViaPlugin("exhausted", { request_limit: 1 });
      expect((await c.send()).status).toBe(200);
      await expectRefused(await c.send(), 402, "limit_exhausted", "false");
      expect(await c.upstream()).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a revoked share is 403 share_revoked with x-should-retry false and reaches no upstream",
    async () => {
      const c = await chatViaPlugin("revoked");
      await c.revoke();
      await expectRefused(await c.send(), 403, "share_revoked", "false");
      expect(await c.upstream()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "revoking mid-stream ends the stream with one share_revoked error event and no [DONE]",
    async () => {
      const c = await chatViaPlugin("revoked-mid-stream");
      const mock = await mockUpstream();
      mock.setScenario(c.model, { stallAfterChunks: 2 });
      const res = await c.send(true);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toStartWith("text/event-stream");
      const ended = readSSE(res);
      await mock.waitForStall(c.model, 10_000);
      await c.revoke();
      expectStreamError(await within(ended, 10_000, "the stream ending after revoke"), "share_revoked");
      expect(await c.upstream()).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an upstream 500 is 502 upstream_error without x-should-retry",
    async () => {
      const c = await chatViaPlugin("upstream-500");
      (await mockUpstream()).setScenario(c.model, { status: 500 });
      await expectRefused(await c.send(), 502, "upstream_error", null);
      expect(await c.upstream()).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );
});
