import { describe, expect, test } from "bun:test";
import {
  BASE,
  TEST_TIMEOUT_MS,
  balances,
  expectNotCountedAsZero,
  expectStreamError,
  friendsPair,
  lend,
  mockUpstream,
  newUsageEvent,
  once,
  openStream,
  readSSE,
  timeoutSetting,
  usageIds,
  within,
  type Json,
  type User,
} from "./helpers";

const MAX_DURATION_MS = timeoutSetting("TS_E2E_UPSTREAM_MAX_DURATION_S", 3600);
const HEADER_TIMEOUT_MS = timeoutSetting("TS_E2E_UPSTREAM_HEADER_TIMEOUT_S", 300);
const IDLE_TIMEOUT_MS = timeoutSetting("TS_E2E_UPSTREAM_IDLE_TIMEOUT_S", 120);
// Slack for timer resolution on a loaded machine; not a contract value.
const MARGIN_MS = 5_000;
const KEEP_ALIVE_MS = 500;
const BOUND_MS = MAX_DURATION_MS + MARGIN_MS;

// Only the max duration can end a request within BOUND_MS when both other timeouts are longer.
const ENABLED = Boolean(BASE) && BOUND_MS < Math.min(HEADER_TIMEOUT_MS, IDLE_TIMEOUT_MS);
if (BASE && !ENABLED) {
  console.warn(
    "tests/e2e/max-duration skipped: it needs TS_UPSTREAM_MAX_DURATION a margin below the header and idle timeouts, e.g. " +
      "TS_UPSTREAM_MAX_DURATION=4s TS_UPSTREAM_HEADER_TIMEOUT=30s tests/scripts/e2e-env.sh <server-worktree> -- bun test ./tests/e2e/max-duration.test.ts",
  );
}

const [M_TRICKLE, M_HANG] = ["e2e-max-trickle", "e2e-max-hang"];

async function expectUnresolvedUsage(user: User, seen: Set<string>, before: Json): Promise<void> {
  const ev = await newUsageEvent(user, seen);
  expect(ev).toMatchObject({ resolution: "unresolved_usage" });
  expect(ev.tokens).toBeUndefined();
  expect(ev.cost).toBeUndefined();
  await expectNotCountedAsZero(user, ev, before);
}

describe.skipIf(!ENABLED)(`a proxied request running past TS_UPSTREAM_MAX_DURATION (${MAX_DURATION_MS} ms)`, () => {
  const setup = once(async () => {
    const pair = await friendsPair();
    const models = [M_TRICKLE, M_HANG];
    return { pair, lent: await lend(pair, models, { models }), mock: await mockUpstream() };
  });

  test(
    "a stream the upstream keeps sending bytes on ends with an upstream_error event and no [DONE], recorded as unresolved usage",
    async () => {
      const { pair, lent, mock } = await setup();
      mock.setScenario(M_TRICKLE, { content: "one two three", stallAfterChunks: 1, keepAliveMs: KEEP_ALIVE_MS });
      const [seen, before] = await Promise.all([usageIds(pair.borrower), balances(pair.borrower)]);
      const controller = new AbortController();
      try {
        const started = performance.now();
        const res = await openStream(pair.borrower.key, `${lent.share.id}/${M_TRICKLE}`, controller.signal);
        expect(res.status).toBe(200);
        await mock.waitForStall(M_TRICKLE);
        const stream = await within(readSSE(res), BOUND_MS, "the client stream ending");

        expect(performance.now() - started).toBeGreaterThanOrEqual(MAX_DURATION_MS);
        expectStreamError(stream, "upstream_error");
      } finally {
        controller.abort();
      }
      await expectUnresolvedUsage(pair.borrower, seen, before);
    },
    BOUND_MS + TEST_TIMEOUT_MS,
  );

  test.each([false, true])(
    "an upstream that sends no headers gets 502 upstream_error at the max duration (stream %p), recorded as unresolved usage",
    async (stream) => {
      const { pair, lent, mock } = await setup();
      mock.setScenario(M_HANG, { headerDelayMs: HEADER_TIMEOUT_MS + MARGIN_MS });
      const [seen, before] = await Promise.all([usageIds(pair.borrower), balances(pair.borrower)]);

      const started = performance.now();
      const res = await fetch(`${BASE}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${pair.borrower.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: `${lent.share.id}/${M_HANG}`, stream, messages: [{ role: "user", content: "e2e ping" }] }),
        signal: AbortSignal.timeout(BOUND_MS),
      });
      const text = await res.text();

      expect(performance.now() - started).toBeGreaterThanOrEqual(MAX_DURATION_MS);
      if (res.status !== 502) throw new Error(`expected HTTP 502, got ${res.status}: ${text.slice(0, 300)}`);
      expect(JSON.parse(text).error.code).toBe("upstream_error");
      expect(res.headers.get("x-should-retry")).toBe("false");
      await expectUnresolvedUsage(pair.borrower, seen, before);
    },
    BOUND_MS + TEST_TIMEOUT_MS,
  );
});
