import { describe, expect, test } from "bun:test";
import { DEFAULT_CONTENT, type MockUpstream, type Scenario } from "../mocks/upstream";
import { validate } from "../integration/contract/schema";
import {
  BASE,
  PRICED_MODEL,
  PROBE_TERMS,
  TEST_TIMEOUT_MS,
  balances,
  borrowableRemaining,
  expectNotCountedAsZero,
  expectStreamError,
  friendsPair,
  getShare,
  lend,
  mockUpstream,
  nano,
  newUsageEvent,
  once,
  openProbeStream,
  openStream,
  poll,
  probeReservation,
  readSSE,
  timeoutSetting,
  upstreamCalls,
  url,
  usageEvents,
  usageIds,
  usd,
  within,
  type Json,
  type Lent,
} from "./helpers";

// Unset outside tests/scripts/e2e-env.sh, where the server runs the contract defaults.
const HEADER_TIMEOUT_MS = timeoutSetting("TS_E2E_UPSTREAM_HEADER_TIMEOUT_S", 300);
const IDLE_TIMEOUT_MS = timeoutSetting("TS_E2E_UPSTREAM_IDLE_TIMEOUT_S", 120);
// Slack for timer resolution on a loaded machine; not a contract value.
const MARGIN_MS = 5_000;
const RESPONSE_WITHIN_MS = 15_000;
const MAX_RETRY_AFTER_S = 3600;
const UPSTREAM_MESSAGE = "Incorrect API key provided";
const REJECTIONS = 3;
const RELEASE_WITHIN_MS = 2_000;
const HEADER_LIMIT_BYTES = 64 * 1024;
const HEADER_SLACK_BYTES = 4 * 1024;
const OVER_HEADER_CASES: [string, number[]][] = [
  ["one 68 KiB header", [HEADER_LIMIT_BYTES + HEADER_SLACK_BYTES]],
  ["17 headers of 4 KiB", Array(17).fill(HEADER_SLACK_BYTES)],
];
// The mock's status line and own headers add well under 1 KiB to this.
const UNDER_HEADER_BYTES = HEADER_LIMIT_BYTES - HEADER_SLACK_BYTES;

const M = (slug: string) => `e2e-uperr-${slug}`;
type ErrorCode = "upstream_error" | "credential_rejected";
const STATUS_CASES: [string, ErrorCode, number, "json" | "html" | "huge", boolean][] = [
  ["400", "upstream_error", 400, "json", false],
  ["401", "credential_rejected", 401, "json", false],
  ["403", "upstream_error", 403, "json", false],
  ["403 to a stream request", "upstream_error", 403, "json", true],
  ["500", "upstream_error", 500, "json", false],
  ["500 to a stream request", "upstream_error", 500, "json", true],
  ["503", "upstream_error", 503, "json", false],
  ["503 to a stream request", "upstream_error", 503, "json", true],
  ["502 to a stream request", "upstream_error", 502, "json", true],
  ["502 with a non-JSON HTML body", "upstream_error", 502, "html", false],
  ["500 with an 8 MiB body", "upstream_error", 500, "huge", false],
];
const STATUS_MODELS = STATUS_CASES.map((_, i) => M(`status-${i}`));
const RATE_LIMIT_CASES: [number | undefined, string][] = [
  [7, "7"],
  [99_999, String(MAX_RETRY_AFTER_S)],
  [undefined, "1"],
];
const RATE_LIMIT_MODELS = RATE_LIMIT_CASES.map((_, i) => M(`rate-limit-${i}`));
const [M_HANG, M_SLOW, M_HEADERS_UNDER, M_RESET] = [M("hang"), M("slow"), M("headers-under"), M("reset")];
const HEADERS_OVER_MODELS = OVER_HEADER_CASES.map((_, i) => M(`headers-over-${i}`));
const STREAM_FAULTS: [string, Scenario][] = [
  ["a non-JSON data frame", { malformedFrameAfterChunks: 1 }],
  ["a clean end of body and no terminator", { endAfterChunks: 1 }],
  ["a dropped connection", { endAfterChunks: 1, endAbruptly: true }],
  ["a stall past the idle timeout", { stallAfterChunks: 1 }],
];
const STREAM_MODELS = STREAM_FAULTS.map((_, i) => M(`stream-fault-${i}`));

type Proxied = { status: number; headers: Headers; text: string; ms: number };
const FINAL = "false";
const RETRYABLE = null;
// A 403 is not a credential problem, but a retry cannot fix it either.
const retryFor = (code: ErrorCode, status: number) => (code === "credential_rejected" || status === 403 ? FINAL : RETRYABLE);

async function proxy(key: string, model: string, stream: boolean, withinMs = RESPONSE_WITHIN_MS): Promise<Proxied> {
  const started = performance.now();
  try {
    const res = await fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "e2e ping" }] }),
      signal: AbortSignal.timeout(withinMs),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, ms: performance.now() - started };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      throw new Error(`POST /v1/chat/completions for ${model} (stream ${stream}): no complete response within ${withinMs} ms`);
    }
    throw err;
  }
}

function expectError(res: Omit<Proxied, "ms">, what: string, retry: typeof FINAL | typeof RETRYABLE, status = 502, code = "upstream_error"): void {
  if (res.status !== status) {
    throw new Error(`${what}: expected HTTP ${status}, got ${res.status}: ${res.text.slice(0, 300)}`);
  }
  expect(res.headers.get("content-type") ?? "").toContain("application/json");
  let body: Json;
  try {
    body = JSON.parse(res.text);
  } catch {
    throw new Error(`${what}: HTTP ${res.status} body is not JSON: ${res.text.slice(0, 300)}`);
  }
  expect(validate({ $ref: "#/components/schemas/Error" }, body)).toEqual([]);
  expect(body.error.code).toBe(code);
  expect(res.headers.get("x-should-retry")).toBe(retry);
}

function expectNothingFromUpstream(res: Omit<Proxied, "ms">, lent: Lent, mock: MockUpstream): void {
  const whole = `${JSON.stringify([...res.headers])}\n${res.text}`;
  expect(whole).not.toContain(lent.credential);
  expect(whole).not.toContain(new URL(mock.url).host);
  expect(res.text).not.toContain(UPSTREAM_MESSAGE);
}

function upstreamBody(kind: "json" | "html" | "huge", credential: string, mockUrl: string): string {
  // A careless upstream echoes the key and its own URL; neither may reach the borrower.
  const echo = `${UPSTREAM_MESSAGE}: ${credential} (${mockUrl}/v1/chat/completions)`;
  if (kind === "html") return `<html><body><h1>502 Bad Gateway</h1>${echo}</body></html>`;
  if (kind === "huge") return JSON.stringify({ error: { message: echo, padding: "x".repeat(8 << 20) } });
  return JSON.stringify({ error: { message: echo, type: "invalid_request_error", param: null, code: "invalid_api_key" } });
}

function modelCalls(mock: MockUpstream, lent: Lent, model: string): number {
  return upstreamCalls(mock, lent.credential).filter((r) => (r.body as Json)?.model === model).length;
}

describe.skipIf(!BASE)("upstream failures through the proxy", () => {
  const setup = once(async () => {
    const pair = await friendsPair();
    const models = [...STATUS_MODELS, ...RATE_LIMIT_MODELS, M_HANG, M_SLOW, ...HEADERS_OVER_MODELS, M_HEADERS_UNDER, M_RESET];
    const lent = await lend(pair, models, { models });
    const limited = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL], usd_limit: usd(1_000_000_000_000n) });
    return { pair, lent, limited, mock: await mockUpstream() };
  });
  const shareModel = async (model: string) => `${(await setup()).lent.share.id}/${model}`;

  test.each(STATUS_CASES.map((c, i) => [...c, STATUS_MODELS[i]] as const))(
    "upstream %s: 502 %s after exactly one upstream call, without the upstream message, credential or URL",
    async (_name, code, status, kind, stream, model) => {
      const { pair, lent, mock } = await setup();
      mock.setScenario(model, { status, errorBody: upstreamBody(kind, lent.credential, mock.url) });
      const calls = modelCalls(mock, lent, model);

      const res = await proxy(pair.borrower.key, await shareModel(model), stream);

      expect(modelCalls(mock, lent, model)).toBe(calls + 1);
      expectError(res, `upstream ${status}`, retryFor(code, status), 502, code);
      expectNothingFromUpstream(res, lent, mock);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([false, true])(
    "an upstream that resets the connection before any response (stream %p): 502 upstream_error after exactly one upstream call",
    async (stream) => {
      const { pair, lent, mock } = await setup();
      mock.setScenario(M_RESET, { resetBeforeResponse: true });
      const calls = modelCalls(mock, lent, M_RESET);

      const res = await proxy(pair.borrower.key, await shareModel(M_RESET), stream);

      expect(modelCalls(mock, lent, M_RESET)).toBe(calls + 1);
      expectError(res, "upstream connection reset", FINAL);
      expectNothingFromUpstream(res, lent, mock);
    },
    TEST_TIMEOUT_MS,
  );

  test.each(STATUS_CASES)(
    "upstream %s on a USD-limited share costs nothing and releases its reservation",
    async (_name, code, status, kind, stream) => {
      const { pair, limited, mock } = await setup();
      mock.setScenario(PRICED_MODEL, { status, errorBody: upstreamBody(kind, limited.credential, mock.url) });

      expectError(await proxy(pair.borrower.key, `${limited.share.id}/${PRICED_MODEL}`, stream), `upstream ${status}`, retryFor(code, status), 502, code);

      await poll(
        "the share's spent to be zero",
        async () => (await getShare(pair.lender, limited.share.id)).spent,
        (spent) => nano(spent) === 0n,
      );
      const priced = (await usageEvents(pair.borrower)).filter((e) => e.share_id === limited.share.id && e.cost !== undefined && nano(e.cost) !== 0n);
      expect(priced).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `after ${REJECTIONS} upstream rejections, a share capped at exactly one reservation still serves the next request`,
    async () => {
      const { pair, mock } = await setup();
      const { spent: reservation } = await probeReservation(pair);
      const capped = await lend(pair, [PRICED_MODEL], { ...PROBE_TERMS, usd_limit: usd(reservation) });
      const send = async () => {
        // Contract: a rejection's release is not ordered before its 502 reaches the client.
        await poll(
          "the share's remaining to cover one reservation again",
          () => borrowableRemaining(pair.borrower, capped.share.id),
          (remaining) => nano(remaining) >= reservation,
          RELEASE_WITHIN_MS,
        );
        const res = await openProbeStream(pair.borrower.key, capped.share.id, AbortSignal.timeout(RESPONSE_WITHIN_MS));
        return { status: res.status, text: await res.text() };
      };

      mock.setScenario(PRICED_MODEL, { status: 500 });
      const statuses: number[] = [];
      for (let i = 0; i < REJECTIONS; i++) statuses.push((await send()).status);
      mock.setScenario(PRICED_MODEL, {});
      const next = await send();

      expect([...statuses, next.status]).toEqual([...Array(REJECTIONS).fill(502), 200]);
      expect(next.text).toContain("[DONE]");
    },
    TEST_TIMEOUT_MS,
  );

  test.each(RATE_LIMIT_CASES.map((c, i) => [...c, RATE_LIMIT_MODELS[i]] as const))(
    "upstream 429 with Retry-After %p: 429 upstream_rate_limited with Retry-After %s",
    async (retryAfter, expected, model) => {
      const { pair, lent, mock } = await setup();
      mock.setScenario(model, { status: 429, retryAfter, errorBody: upstreamBody("json", lent.credential, mock.url) });

      const res = await proxy(pair.borrower.key, await shareModel(model), false);

      expectError(res, "upstream 429", RETRYABLE, 429, "upstream_rate_limited");
      expect(res.headers.get("retry-after")).toBe(expected);
      expectNothingFromUpstream(res, lent, mock);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `an upstream that never sends headers gets 502 upstream_error after the ${HEADER_TIMEOUT_MS} ms header timeout, streamed or not`,
    async () => {
      const { pair, mock } = await setup();
      const bound = HEADER_TIMEOUT_MS + MARGIN_MS;
      mock.setScenario(M_HANG, { headerDelayMs: 2 * bound });
      const model = await shareModel(M_HANG);
      const results = await Promise.all([false, true].map((stream) => proxy(pair.borrower.key, model, stream, bound)));
      for (const res of results) {
        expectError(res, "silent upstream", FINAL);
        expect(res.ms).toBeGreaterThanOrEqual(HEADER_TIMEOUT_MS);
      }
    },
    HEADER_TIMEOUT_MS + MARGIN_MS + TEST_TIMEOUT_MS,
  );

  test(
    "an upstream that sends headers well within the header timeout still succeeds",
    async () => {
      const { pair, mock } = await setup();
      mock.setScenario(M_SLOW, { headerDelayMs: Math.min(2_000, HEADER_TIMEOUT_MS / 2) });
      const res = await proxy(pair.borrower.key, await shareModel(M_SLOW), false);
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text).choices[0].message.content).toBe(DEFAULT_CONTENT);
    },
    TEST_TIMEOUT_MS,
  );

  test.each(OVER_HEADER_CASES.flatMap(([name, sizes], i) => [false, true].map((stream) => [name, stream, sizes, HEADERS_OVER_MODELS[i]] as const)))(
    "upstream response headers totalling over 64 KiB as %s (stream %p): 502 upstream_error, recorded as unresolved usage",
    async (_name, stream, sizes, model) => {
      const { pair, mock } = await setup();
      mock.setScenario(model, { paddingHeaders: sizes });
      const [seen, before] = await Promise.all([usageIds(pair.borrower), balances(pair.borrower)]);

      const res = await proxy(pair.borrower.key, await shareModel(model), stream);

      expectError(res, "oversized upstream headers", FINAL);
      const ev = await newUsageEvent(pair.borrower, seen);
      expect(ev).toMatchObject({ resolution: "unresolved_usage" });
      expect(ev.tokens).toBeUndefined();
      expect(ev.cost).toBeUndefined();
      await expectNotCountedAsZero(pair.borrower, ev, before);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([false, true])(
    "upstream response headers totalling under 64 KiB (stream %p) still succeed",
    async (stream) => {
      const { pair, mock } = await setup();
      mock.setScenario(M_HEADERS_UNDER, { paddingHeaders: [UNDER_HEADER_BYTES] });

      const res = await proxy(pair.borrower.key, await shareModel(M_HEADERS_UNDER), stream);

      if (res.status !== 200) throw new Error(`headers totalling under 64 KiB: expected HTTP 200, got ${res.status}: ${res.text.slice(0, 300)}`);
      if (stream) expect(res.text).toContain("data: [DONE]");
      else expect(JSON.parse(res.text).choices[0].message.content).toBe(DEFAULT_CONTENT);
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
          // Any silence on a started stream is bounded by the idle timeout.
          const stream = await within(readSSE(res), IDLE_TIMEOUT_MS + MARGIN_MS, "the client stream ending");
          if (fault.stallAfterChunks !== undefined) {
            expectStreamError(stream, "upstream_error");
            expectNothingFromUpstream({ status: res.status, headers: res.headers, text: stream.data.join("\n") }, lent, mock);
          }
        } else {
          expectError({ status: res.status, headers: res.headers, text: await res.text() }, "broken stream", FINAL);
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
    IDLE_TIMEOUT_MS + MARGIN_MS + TEST_TIMEOUT_MS,
  );
});
