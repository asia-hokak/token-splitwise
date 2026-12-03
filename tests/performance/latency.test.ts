import { describe, expect, test } from "bun:test";
import { once, within } from "../e2e/helpers";
import {
  BASE,
  chat,
  friendsPair,
  lendPriced,
  must,
  type Pair,
  PER_USER_IN_FLIGHT,
  PRICED_MODEL,
  streamChat,
  tally,
  TEST_TIMEOUT_MS,
} from "./helpers";

const SAMPLES = 50;
const WARMUP = 3;
const CONCURRENT_STREAMS = 50;
const BORROWERS = Math.ceil(CONCURRENT_STREAMS / PER_USER_IN_FLIGHT);
const STREAMS_BUDGET_MS = 30_000;
const MAX_P95_OVERHEAD_MS = maxOverheadMs(process.env.TS_PERF_MAX_P95_OVERHEAD_MS);

function maxOverheadMs(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 250;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`TS_PERF_MAX_P95_OVERHEAD_MS must be a positive number, got ${JSON.stringify(raw)}`);
  return ms;
}

function percentile(samples: number[], q: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}

async function timed(fn: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

describe.skipIf(!BASE)("proxy latency and stability", () => {
  const pair = once(friendsPair);

  test(
    `p95 proxy overhead over a direct mock call stays under the budget (${SAMPLES} sequential requests each)`,
    async () => {
      const s = await lendPriced(await pair());
      const directCredential = `perf-cred-${crypto.randomUUID()}`;
      const viaProxy = async () => must(await chat(s.borrower.key, s.model), 200, "proxied chat");
      const direct = async () => {
        const res = await fetch(`${s.mock.url}/v1/chat/completions`, {
          method: "POST",
          headers: { authorization: `Bearer ${directCredential}`, "content-type": "application/json" },
          body: JSON.stringify({ model: PRICED_MODEL, stream: false, messages: [{ role: "user", content: "perf ping" }] }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status !== 200) throw new Error(`direct mock call: HTTP ${res.status}: ${await res.text()}`);
        await res.json();
      };

      for (let i = 0; i < WARMUP; i++) {
        await viaProxy();
        await direct();
      }
      const proxied: number[] = [];
      const directs: number[] = [];
      // Interleaved so drift on the host affects both series alike.
      for (let i = 0; i < SAMPLES; i++) {
        proxied.push(await timed(viaProxy));
        directs.push(await timed(direct));
      }

      const [p50, p95] = [percentile(proxied, 0.5), percentile(proxied, 0.95)];
      const [d50, d95] = [percentile(directs, 0.5), percentile(directs, 0.95)];
      const overhead = p95 - d95;
      console.log(
        `latency over ${SAMPLES} sequential requests: proxy p50 ${p50.toFixed(1)} ms p95 ${p95.toFixed(1)} ms; ` +
          `direct p50 ${d50.toFixed(1)} ms p95 ${d95.toFixed(1)} ms; overhead p50 ${(p50 - d50).toFixed(1)} ms ` +
          `p95 ${overhead.toFixed(1)} ms (max ${MAX_P95_OVERHEAD_MS} ms)`,
      );
      expect(overhead).toBeLessThan(MAX_P95_OVERHEAD_MS);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    `${CONCURRENT_STREAMS} concurrent streams over ${BORROWERS} borrowers all complete with [DONE] within ${STREAMS_BUDGET_MS} ms`,
    async () => {
      const pairs: Pair[] = [];
      for (let i = 0; i < BORROWERS; i++) pairs.push(await friendsPair());
      const lent = await Promise.all(pairs.map((pair) => lendPriced(pair)));
      const { DEFAULT_CONTENT } = await import("../mocks/upstream");
      const start = performance.now();
      const streams = await within(
        Promise.all(
          Array.from({ length: CONCURRENT_STREAMS }, (_, i) => {
            const s = lent[i % BORROWERS];
            return streamChat(s.borrower.key, s.model);
          }),
        ),
        STREAMS_BUDGET_MS,
        `${CONCURRENT_STREAMS} concurrent streams`,
      );
      console.log(`${CONCURRENT_STREAMS} concurrent streams finished in ${(performance.now() - start).toFixed(0)} ms`);

      expect(tally(streams)).toEqual({ 200: CONCURRENT_STREAMS });
      expect(streams.filter((r) => !r.done || r.error || r.content !== DEFAULT_CONTENT)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
