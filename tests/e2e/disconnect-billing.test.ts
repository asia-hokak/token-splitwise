import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  friendsPair,
  lend,
  mockUpstream,
  must,
  nano,
  newUsageEvent,
  once,
  upstreamCalls,
  url,
  usageIds,
  usd,
  within,
  type Json,
  type Pair,
} from "./helpers";

const MAX_TOKENS = 5;
const DELTAS_BEFORE_ABORT = 2;
const STREAMS_TO_EXHAUST = 3;
const PROBE_LIMIT = usd(1_000_000_000n);
const TERMS = { models: [PRICED_MODEL], max_output_tokens: MAX_TOKENS };

function startStream(key: string, model: string, signal: AbortSignal): Promise<Response> {
  return fetch(url("/v1/chat/completions"), {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ model, stream: true, max_tokens: MAX_TOKENS, messages: [{ role: "user", content: "e2e ping" }] }),
    signal,
  });
}

async function readContentDeltas(body: ReadableStream<Uint8Array>, count: number): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let deltas = 0;
  let buffer = "";
  while (deltas < count) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended after ${deltas} content deltas`);
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      if (JSON.parse(line.slice(5)).choices?.[0]?.delta?.content) deltas++;
    }
  }
}

async function abandonStream(p: Pair, share: Json): Promise<{ event: Json; spent: bigint }> {
  const mock = await mockUpstream();
  const seen = await usageIds(p.borrower);
  const controller = new AbortController();
  try {
    const res = await startStream(p.borrower.key, `${share.id}/${PRICED_MODEL}`, controller.signal);
    if (res.status !== 200 || !res.body) throw new Error(`stream via ${share.id}: expected HTTP 200, got ${res.status}: ${await res.text()}`);
    await within(readContentDeltas(res.body, DELTAS_BEFORE_ABORT), 10_000, `${DELTAS_BEFORE_ABORT} content deltas`);
    await mock.waitForStall(PRICED_MODEL, 10_000);
  } finally {
    controller.abort();
  }
  const event = await newUsageEvent(p.borrower, seen);
  // The shared mock queues upstream aborts per model; take ours so later files waiting on PRICED_MODEL get their own.
  await mock.waitForAbort(PRICED_MODEL, 2_000).catch(() => undefined);
  const read = must(await call("GET", `/shares/${share.id}`, { session: p.lender.session }), 200, "get share");
  return { event, spent: nano(read.spent) };
}

describe.skipIf(!BASE)("streams the client abandons on a USD-limited share", () => {
  const probe = once(async () => {
    const p = await friendsPair();
    const mock = await mockUpstream();
    mock.setScenario(PRICED_MODEL, { stallAfterChunks: DELTAS_BEFORE_ABORT });
    const lent = await lend(p, [PRICED_MODEL], { ...TERMS, usd_limit: PROBE_LIMIT });
    return { p, mock, lent, ...(await abandonStream(p, lent.share)) };
  });

  const run = once(async () => {
    const { p, mock, spent: reservation } = await probe();
    if (reservation <= 0n) throw new Error(`an abandoned stream left the share's spent at ${reservation} nano-USD: its reservation was released`);

    const capped = await lend(p, [PRICED_MODEL], { ...TERMS, usd_limit: usd(BigInt(STREAMS_TO_EXHAUST) * reservation) });
    const abandoned: Awaited<ReturnType<typeof abandonStream>>[] = [];
    for (let i = 0; i < STREAMS_TO_EXHAUST; i++) abandoned.push(await abandonStream(p, capped.share));

    const controller = new AbortController();
    const next = await startStream(p.borrower.key, `${capped.share.id}/${PRICED_MODEL}`, controller.signal);
    const nextBody = next.headers.get("content-type")?.includes("json") ? await next.json() : undefined;
    controller.abort();

    return { reservation, capped, abandoned, next, nextBody, mock };
  });

  const unresolved = (event: Json): Json => ({ resolution: event.resolution, tokens: event.tokens, cost: event.cost });

  test(
    "an abandoned stream is recorded as unresolved_usage with no tokens and no cost, never priced from partial counts",
    async () => {
      const probed = await probe();
      expect(probed.event.share_id).toBe(probed.lent.share.id);
      expect(unresolved(probed.event)).toEqual({ resolution: "unresolved_usage" });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "each abandoned stream stays unresolved and keeps its whole reservation counted: spent rises by the same positive amount every time",
    async () => {
      const r = await run();
      expect(r.abandoned.map(({ event }) => event.share_id)).toEqual(r.abandoned.map(() => r.capped.share.id));
      expect(r.abandoned.map(({ event }) => unresolved(event))).toEqual(r.abandoned.map(() => ({ resolution: "unresolved_usage" })));
      expect(r.abandoned.map(({ spent }) => spent)).toEqual(r.abandoned.map((_, i) => BigInt(i + 1) * r.reservation));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "once abandoned reservations fill the USD limit, the next request is 402 limit_exhausted before upstream",
    async () => {
      const r = await run();
      expect(r.next.status).toBe(402);
      expect(r.nextBody?.error?.code).toBe("limit_exhausted");
      expect(upstreamCalls(r.mock, r.capped.credential)).toHaveLength(STREAMS_TO_EXHAUST);
    },
    TEST_TIMEOUT_MS,
  );
});
