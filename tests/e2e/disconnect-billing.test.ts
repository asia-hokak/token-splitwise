import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  PROBE_TERMS,
  TEST_TIMEOUT_MS,
  abandonStream,
  borrowableRemaining,
  friendsPair,
  lend,
  mockUpstream,
  nano,
  once,
  openProbeStream,
  probeReservation,
  spentOf,
  upstreamCalls,
  usd,
  type Json,
} from "./helpers";

const STREAMS_TO_EXHAUST = 3;

describe.skipIf(!BASE)("streams the client abandons on a USD-limited share", () => {
  const probe = once(async () => {
    const p = await friendsPair();
    const mock = await mockUpstream();
    return { p, mock, ...(await probeReservation(p)) };
  });

  const run = once(async () => {
    const { p, mock, spent: reservation } = await probe();
    if (reservation <= 0n) throw new Error(`an abandoned stream left the share's spent at ${reservation} nano-USD: its reservation was released`);

    const capped = await lend(p, [PRICED_MODEL], { ...PROBE_TERMS, usd_limit: usd(BigInt(STREAMS_TO_EXHAUST) * reservation) });
    const abandoned: Awaited<ReturnType<typeof abandonStream>>[] = [];
    for (let i = 0; i < STREAMS_TO_EXHAUST; i++) abandoned.push(await abandonStream(p, capped.share));

    const controller = new AbortController();
    const next = await openProbeStream(p.borrower.key, capped.share.id, controller.signal);
    const nextBody = next.headers.get("content-type")?.includes("json") ? await next.json() : undefined;
    controller.abort();

    return { reservation, capped, abandoned, next, nextBody, mock };
  });

  const inFlight = once(async () => {
    const { p, spent: reservation } = await probe();
    const limit = 2n * reservation;
    const lent = await lend(p, [PRICED_MODEL], { ...PROBE_TERMS, usd_limit: usd(limit) });
    let during: Json;
    const after = await abandonStream(p, lent.share, async () => {
      during = { remaining: nano(await borrowableRemaining(p.borrower, lent.share.id)), spent: await spentOf(p.lender, lent.share.id) };
    });
    return { reservation, limit, during, after };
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
    "a stream in flight holds its reservation in remaining but not in spent; once abandoned, spent is that reservation",
    async () => {
      const r = await inFlight();
      expect(r.during.spent).toBe(0n);
      expect(r.during.remaining).toBeLessThanOrEqual(r.limit - r.reservation);
      expect(r.during.remaining).toBeGreaterThanOrEqual(0n);
      expect(r.after.spent).toBe(r.reservation);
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
