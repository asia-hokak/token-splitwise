import { describe, expect, test } from "bun:test";
import { DEFAULT_CONTENT, type MockUpstream, type Scenario } from "../mocks/upstream";
import { validate } from "../integration/contract/schema";
import {
  BASE,
  TEST_TIMEOUT_MS,
  balances,
  expectNotCountedAsZero,
  friendsPair,
  lend,
  mockUpstream,
  newUsageEvent,
  once,
  openStream,
  readSSE,
  url,
  usageIds,
  within,
  type Json,
} from "./helpers";

// The contract names no upstream timeout; this is the test's own ceiling for "does not hang forever".
const GIVE_UP_WITHIN_MS = 120_000;
const RESPONSE_WITHIN_MS = 15_000;

const UPSTREAM_MESSAGE = "Incorrect API key provided";

const M = (slug: string) => `e2e-uperr-${slug}`;
const STATUS_CASES: [string, number, "json" | "html" | "huge", boolean][] = [
  ["400", 400, "json", false],
  ["401", 401, "json", false],
  ["429", 429, "json", false],
  ["500", 500, "json", false],
  ["503 to a stream request", 503, "json", true],
  ["502 with a non-JSON HTML body", 502, "html", false],
  ["500 with an 8 MiB body", 500, "huge", false],
];
const STATUS_MODELS = STATUS_CASES.map((_, i) => M(`status-${i}`));
const [M_HANG, M_SLOW] = [M("hang"), M("slow")];
const STREAM_FAULTS: [string, Scenario][] = [
  ["a non-JSON data frame", { malformedFrameAfterChunks: 1 }],
  ["a clean end of body and no terminator", { endAfterChunks: 1 }],
  ["a dropped connection", { endAfterChunks: 1, endAbruptly: true }],
];
const STREAM_MODELS = STREAM_FAULTS.map((_, i) => M(`stream-fault-${i}`));

type Proxied = { status: number; headers: Headers; text: string };

async function proxy(key: string, model: string, stream: boolean, withinMs = RESPONSE_WITHIN_MS): Promise<Proxied> {
  try {
    const res = await fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "e2e ping" }] }),
      signal: AbortSignal.timeout(withinMs),
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(`POST /v1/chat/completions for ${model} (stream ${stream}): no complete response within ${withinMs} ms`);
    }
    throw err;
  }
}

function expectUpstreamError(res: Proxied, what: string, statuses = [502]): void {
  if (!statuses.includes(res.status)) {
    throw new Error(`${what}: expected HTTP ${statuses.join(" or ")}, got ${res.status}: ${res.text.slice(0, 300)}`);
  }
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  let body: Json;
  try {
    body = JSON.parse(res.text);
  } catch {
    throw new Error(`${what}: HTTP ${res.status} body is not JSON: ${res.text.slice(0, 300)}`);
  }
  expect(validate({ $ref: "#/components/schemas/Error" }, body)).toEqual([]);
  if (res.status === 502) expect(body.error.code).toBe("upstream_error");
}

function upstreamBody(kind: "json" | "html" | "huge", credential: string, mockUrl: string): string {
  // A careless upstream echoes the key and its own URL; neither may reach the borrower.
  const echo = `${UPSTREAM_MESSAGE}: ${credential} (${mockUrl}/v1/chat/completions)`;
  if (kind === "html") return `<html><body><h1>502 Bad Gateway</h1>${echo}</body></html>`;
  if (kind === "huge") return JSON.stringify({ error: { message: echo, padding: "x".repeat(8 << 20) } });
  return JSON.stringify({ error: { message: echo, type: "invalid_request_error", param: null, code: "invalid_api_key" } });
}

function modelCalls(mock: MockUpstream, model: string): number {
  return mock.requests.filter((r) => (r.body as Json)?.model === model).length;
}

describe.skipIf(!BASE)("upstream failures through the proxy", () => {
  const setup = once(async () => {
    const pair = await friendsPair();
    const models = [...STATUS_MODELS, M_HANG, M_SLOW];
    const lent = await lend(pair, models, { models });
    return { pair, lent, mock: await mockUpstream() };
  });
  const shareModel = async (model: string) => `${(await setup()).lent.share.id}/${model}`;

  test.each(STATUS_CASES.map((c, i) => [...c, STATUS_MODELS[i]] as const))(
    "upstream %s: 502 upstream_error without the upstream message, credential or URL",
    async (_name, status, kind, stream, model) => {
      const { pair, lent, mock } = await setup();
      const body = upstreamBody(kind, lent.credential, mock.url);
      mock.setScenario(model, { status, errorBody: body });
      const calls = modelCalls(mock, model);

      const res = await proxy(pair.borrower.key, await shareModel(model), stream);

      expect(modelCalls(mock, model)).toBeGreaterThan(calls);
      // The contract lists 429 TooManyRequests without saying whose rate limit it reports.
      expectUpstreamError(res, `upstream ${status}`, status === 429 ? [429, 502] : [502]);
      const whole = `${JSON.stringify([...res.headers])}\n${res.text}`;
      expect(whole).not.toContain(lent.credential);
      expect(whole).not.toContain(new URL(mock.url).host);
      expect(res.text).not.toContain(UPSTREAM_MESSAGE);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an upstream that never sends headers gets 502 upstream_error in bounded time, streamed or not",
    async () => {
      const { pair, mock } = await setup();
      mock.setScenario(M_HANG, { headerDelayMs: 10 * GIVE_UP_WITHIN_MS });
      const model = await shareModel(M_HANG);
      const results = await Promise.all([false, true].map((stream) => proxy(pair.borrower.key, model, stream, GIVE_UP_WITHIN_MS)));
      for (const res of results) expectUpstreamError(res, "silent upstream");
    },
    GIVE_UP_WITHIN_MS + TEST_TIMEOUT_MS,
  );

  test(
    "an upstream that sends headers after 2 s still succeeds",
    async () => {
      const { pair, mock } = await setup();
      mock.setScenario(M_SLOW, { headerDelayMs: 2_000 });
      const res = await proxy(pair.borrower.key, await shareModel(M_SLOW), false);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text).choices[0].message.content).toBe(DEFAULT_CONTENT);
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("broken upstream streams through the proxy", () => {
  const setup = once(async () => {
    const pair = await friendsPair();
    const lent = await lend(pair, STREAM_MODELS, { models: STREAM_MODELS });
    return { pair, lent, mock: await mockUpstream() };
  });

  test.each(STREAM_FAULTS.map((c, i) => [...c, STREAM_MODELS[i]] as const))(
    "an upstream stream with %s ends the client stream, and usage is never counted as zero",
    async (_name, fault, model) => {
      const { pair, lent, mock } = await setup();
      mock.setScenario(model, { content: "one two three", ...fault });
      const [seen, before] = await Promise.all([usageIds(pair.borrower), balances(pair.borrower)]);
      const controller = new AbortController();
      try {
        const res = await openStream(pair.borrower.key, `${lent.share.id}/${model}`, controller.signal);
        if (res.status === 200) {
          await within(readSSE(res), RESPONSE_WITHIN_MS, "the client stream ending");
        } else {
          expectUpstreamError({ status: res.status, headers: res.headers, text: await res.text() }, "broken stream");
        }
      } finally {
        controller.abort();
      }

      const ev = await newUsageEvent(pair.borrower, seen);
      expect(ev.cost).toBeUndefined();
      if (fault.malformedFrameAfterChunks !== undefined && ev.resolution === "unresolved_pricing") {
        // The usage frame after the bad one was read; only the model's missing rate card leaves it unvalued.
        expect(ev.tokens).toMatchObject({ input: 10, output: 5, cache_read: 0, cache_write: 0, reasoning: 0 });
      } else {
        expect(ev.resolution).toBe("unresolved_usage");
        expect(ev.tokens).toBeUndefined();
      }
      await expectNotCountedAsZero(pair.borrower, ev, before);
    },
    TEST_TIMEOUT_MS,
  );
});
