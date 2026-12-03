import { describe, expect, test } from "bun:test";
import { type ModelInfo, type PluginContext, type ProviderInfo, setupProvider } from "../../../src/opencode-plugin/src/server";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  friendsPair,
  lend,
  mockUpstream,
  nano,
  resolvedUsageEvent,
  upstreamCalls,
  usageIds,
} from "../../e2e/helpers";

// tests/fixtures/rate-card.sql: input 1000 + output 2000 nano-USD per token.
const USAGE = { prompt_tokens: 120, completion_tokens: 30 };
const COST_NANO = 120n * 1000n + 30n * 2000n;

async function addedProvider(apiKey: string) {
  const added: { info: ProviderInfo; models: readonly ModelInfo[] }[] = [];
  const ctx: PluginContext = {
    options: {},
    provider: { transform: async (edit) => edit({ add: (input) => void added.push(input) }), reload: async () => {} },
  };
  const stopRefreshing = await setupProvider(ctx, { TOKEN_SPLITWISE_URL: BASE, TOKEN_SPLITWISE_API_KEY: apiKey }, fetch);
  stopRefreshing?.();
  expect(added).toHaveLength(1);
  return added[0]!;
}

describe.skipIf(!process.env.TS_E2E_BASE_URL)("the plugin's provider against the server", () => {
  test(
    "lists a direct share as <share_id>/<model>, and a chat through it reaches the lender's upstream and is billed exactly",
    async () => {
      const mock = await mockUpstream();
      const marker = `plugin-provider-${crypto.randomUUID()}`;
      mock.setScenario(PRICED_MODEL, { content: marker, usage: USAGE });
      const pair = await friendsPair();
      const { share, credential } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const borrower = pair.borrower;

      const { info, models } = await addedProvider(borrower.key);
      expect(info.settings.baseURL).toBe(`${BASE}/v1`);
      expect(models.map((m) => m.id)).toEqual([`${share.id}/${PRICED_MODEL}`]);

      const seen = await usageIds(borrower);
      const res = await fetch(`${info.settings.baseURL}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${info.settings.apiKey}`, "content-type": "application/json" },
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
});
