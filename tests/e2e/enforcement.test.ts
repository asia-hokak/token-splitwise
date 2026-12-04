import { describe, expect, test } from "bun:test";
import {
  BASE,
  INPUT_TOKEN_NANO,
  PRICED_MODEL,
  PROBE_TERMS,
  TEST_TIMEOUT_MS,
  balances,
  befriend,
  borrowRows,
  call,
  chat,
  createMockProvider,
  createShare,
  expectFinal,
  expectNotCountedAsZero,
  expectRejected,
  expectStreamError,
  friendsPair,
  lend,
  mockUpstream,
  must,
  nano,
  newUsageEvent,
  newUser,
  once,
  openProbeStream,
  openStream,
  poll,
  probeReservation,
  randomHex,
  readSSE,
  resolvedUsageEvent,
  stalledStream,
  upstreamCalls,
  usageIds,
  usd,
  within,
  type HttpResult,
  type Json,
  type Lent,
  type Pair,
  type ShareTerms,
} from "./helpers";

const STOP_WITHIN_MS = 10_000;
const HOUR_MS = 3_600_000;
const STARTS_WITHIN_MS = 5_000;
const PRICED_INPUT_TOKENS = 10;
const PRICED_COST = BigInt(PRICED_INPUT_TOKENS) * INPUT_TOKEN_NANO;
const OUTPUT_CAP = 100;
const CAP_MODEL = "e2e-enforce-output-cap";

function changeState(p: Pair, shareId: string, action: string): Promise<HttpResult> {
  return call("POST", `/shares/${shareId}/${action}`, { session: p.lender.session });
}

async function getShare(p: Pair, shareId: string): Promise<Json> {
  return must(await call("GET", `/shares/${shareId}`, { session: p.lender.session }), 200, "get share");
}

async function shareStatus(p: Pair, shareId: string): Promise<string> {
  return (await getShare(p, shareId)).status;
}

function patchShare(p: Pair, shareId: string, body: Json): Promise<HttpResult> {
  return call("PATCH", `/shares/${shareId}`, { session: p.lender.session, body });
}

async function updateShare(p: Pair, shareId: string, body: Json): Promise<Json> {
  return must(await patchShare(p, shareId, body), 200, "update share");
}

async function sharedModelIds(p: Pair, shareId: string): Promise<string[]> {
  const models = must(await call("GET", "/v1/models", { key: p.borrower.key }), 200, "list models").data;
  return models.map((m: Json) => m.id).filter((id: string) => id.startsWith(`${shareId}/`));
}

async function pricedChat(p: Pair, shareId: string): Promise<Json> {
  const mock = await mockUpstream();
  mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: PRICED_INPUT_TOKENS, completion_tokens: 0 } });
  const seen = await usageIds(p.borrower);
  must(await chat(p.borrower.key, `${shareId}/${PRICED_MODEL}`), 200, "priced request");
  return resolvedUsageEvent(p.borrower, seen, PRICED_MODEL);
}

async function stopMidStream(p: Pair, model: string, terms: Partial<ShareTerms>, stop: (lent: Lent & { share: Json }) => Promise<unknown>) {
  const mock = await mockUpstream();
  const lent = await lend(p, [model], { models: [model], ...terms });
  const controller = new AbortController();
  try {
    const s = await stalledStream(p.borrower, lent.share.id, model, controller);
    await stop(lent);
    const stream = await within(s.result, STOP_WITHIN_MS, `the stream on ${model} ending`);
    return { stream, upstream: s.upstream, aborted: await mock.waitForAbort(model, STOP_WITHIN_MS) };
  } finally {
    controller.abort();
  }
}

async function stopMidRequest(p: Pair, model: string, terms: Partial<ShareTerms>, stop: (lent: Lent & { share: Json }) => Promise<unknown>) {
  const mock = await mockUpstream();
  const lent = await lend(p, [model], { models: [model], ...terms });
  mock.setScenario(model, { headerDelayMs: 2 * STOP_WITHIN_MS });
  const body = { model: `${lent.share.id}/${model}`, max_tokens: PROBE_TERMS.max_output_tokens, messages: [{ role: "user", content: "e2e ping" }] };
  const pending = call("POST", "/v1/chat/completions", { key: p.borrower.key, body });
  const [upstream] = await poll(
    `the request on ${model} reaching the upstream`,
    async () => upstreamCalls(mock, lent.credential),
    (calls) => calls.length > 0,
  );
  await stop(lent);
  const res = await within(pending, STOP_WITHIN_MS, `the request on ${model} ending`);
  return { res, upstream, aborted: await mock.waitForAbort(model, STOP_WITHIN_MS) };
}

describe.skipIf(!BASE)("share enforcement", () => {
  const pair = once(friendsPair);

  const revokeMidStream = once(async () => {
    const p = await pair();
    const mock = await mockUpstream();
    const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL] });
    const before = await balances(p.borrower);
    const seen = await usageIds(p.borrower);
    // Priced, so only the never-sent usage keeps the cancelled event from a cost.
    mock.setScenario(PRICED_MODEL, { stallAfterChunks: 2 });
    const controller = new AbortController();
    const res = await openStream(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`, controller.signal);
    if (res.status !== 200) {
      controller.abort();
      throw new Error(`stream via the share: expected HTTP 200, got ${res.status}`);
    }
    const ended = readSSE(res);
    await mock.waitForStall(PRICED_MODEL, 10_000);
    const revoke = await call("POST", `/shares/${lent.share.id}/revoke`, { session: p.lender.session });
    return { ...p, mock, lent, before, seen, ended, revoke, controller };
  });

  const streamEnded = once(async () => {
    const r = await revokeMidStream();
    try {
      return await within(r.ended, 10_000, "the client stream ending after revoke");
    } finally {
      r.controller.abort();
    }
  });

  test(
    "revoking a share ends its in-flight stream and cancels the upstream request",
    async () => {
      const r = await revokeMidStream();
      expect(must(r.revoke, 200, "revoke share").status).toBe("revoked");
      await streamEnded();
      const aborted = await r.mock.waitForAbort(PRICED_MODEL, 10_000);
      expect(aborted.headers.authorization).toBe(`Bearer ${r.lent.credential}`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a stream cancelled by revoke is recorded as cancelled and unresolved, never counted as zero",
    async () => {
      const r = await revokeMidStream();
      await streamEnded();
      const ev = await newUsageEvent(r.borrower, r.seen);
      expect(ev.share_id).toBe(r.lent.share.id);
      expect(ev.outcome).toBe("cancelled");
      expect(ev.resolution).toBe("unresolved_usage");
      expect(ev.tokens).toBeUndefined();
      expect(ev.cost).toBeUndefined();
      await expectNotCountedAsZero(r.borrower, ev, r.before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a revoked share rejects new requests with 403 share_revoked before upstream",
    async () => {
      const r = await revokeMidStream();
      must(r.revoke, 200, "revoke share");
      const calls = upstreamCalls(r.mock, r.lent.credential).length;
      expectFinal(await chat(r.borrower.key, `${r.lent.share.id}/${PRICED_MODEL}`), 403, "share_revoked");
      expect(upstreamCalls(r.mock, r.lent.credential)).toHaveLength(calls);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "deleting the provider ends its share's in-flight stream with share_revoked and cancels the upstream request",
    async () => {
      const p = await pair();
      const r = await stopMidStream(p, "e2e-enforce-stop-delete", {}, async (lent) =>
        must(await call("DELETE", `/providers/${lent.provider.id}`, { session: p.lender.session }), 204, "delete provider"),
      );
      expectStreamError(r.stream, "share_revoked");
      expect(r.aborted).toBe(r.upstream);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share expiring mid-stream ends the stream with share_expired and cancels the upstream request",
    async () => {
      const endsAt = Date.now() + 5_000;
      const r = await stopMidStream(await pair(), "e2e-enforce-stop-expiry", { ends_at: new Date(endsAt).toISOString() }, () =>
        Bun.sleep(Math.max(0, endsAt - Date.now())),
      );
      expectStreamError(r.stream, "share_expired");
      expect(r.aborted).toBe(r.upstream);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "another request's priced usage reaching the USD limit ends a started stream with limit_exhausted and cancels its upstream request",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const { spent: reservation } = await probeReservation(p);
      // Fits both requests' reservations, so only the second request's priced usage can reach it.
      const limit = 2n * reservation;
      const r = await stopMidStream(p, PRICED_MODEL, { ...PROBE_TERMS, usd_limit: usd(limit) }, async (lent) => {
        mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: Number(limit / INPUT_TOKEN_NANO) + 1, completion_tokens: 0 } });
        const res = await openProbeStream(p.borrower.key, lent.share.id, AbortSignal.timeout(15_000));
        expect(res.status).toBe(200);
        expect((await readSSE(res)).done).toBe(true);
      });
      expectStreamError(r.stream, "limit_exhausted");
      expect(r.aborted).toBe(r.upstream);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "revoking a share mid-request ends a non-streaming request with 403 share_revoked, final, and cancels the upstream request",
    async () => {
      const p = await pair();
      const r = await stopMidRequest(p, "e2e-enforce-nonstream-revoke", {}, async (lent) => must(await changeState(p, lent.share.id, "revoke"), 200, "revoke share"));
      expectFinal(r.res, 403, "share_revoked");
      expect(r.aborted).toBe(r.upstream);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share expiring mid-request ends a non-streaming request with 403 share_expired, final, and cancels the upstream request",
    async () => {
      const endsAt = Date.now() + 2_000;
      const r = await stopMidRequest(await pair(), "e2e-enforce-nonstream-expiry", { ends_at: new Date(endsAt).toISOString() }, () =>
        Bun.sleep(Math.max(0, endsAt - Date.now())),
      );
      expectFinal(r.res, 403, "share_expired");
      expect(r.aborted).toBe(r.upstream);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "another request's priced usage reaching the USD limit ends a non-streaming request with 402 limit_exhausted, final, and cancels the upstream request",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const { spent: reservation } = await probeReservation(p);
      const limit = 2n * reservation;
      const r = await stopMidRequest(p, PRICED_MODEL, { ...PROBE_TERMS, usd_limit: usd(limit) }, async (lent) => {
        mock.setScenario(PRICED_MODEL, { usage: { prompt_tokens: Number(limit / INPUT_TOKEN_NANO) + 1, completion_tokens: 0 } });
        const res = await openProbeStream(p.borrower.key, lent.share.id, AbortSignal.timeout(15_000));
        expect(res.status).toBe(200);
        expect((await readSSE(res)).done).toBe(true);
      });
      expectFinal(r.res, 402, "limit_exhausted");
      expect(r.aborted).toBe(r.upstream);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a request-count limit never stops a started stream",
    async () => {
      const p = await pair();
      const model = "e2e-enforce-stream-request-limit";
      const lent = await lend(p, [model], { models: [model], request_limit: 1 });
      const controller = new AbortController();
      try {
        const s = await stalledStream(p.borrower, lent.share.id, model, controller);
        await Bun.sleep(STOP_WITHIN_MS);
        expect(s.ended()).toBe(false);
      } finally {
        controller.abort();
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "request_limit 1: the second request is 402 limit_exhausted before upstream and the share is exhausted",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-limit";
      const lent = await lend(p, [model], { models: [model], request_limit: 1 });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "first request");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 402, "limit_exhausted");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      const share = await poll(
        "share status exhausted",
        async () => must(await call("GET", `/shares/${lent.share.id}`, { session: p.lender.session }), 200, "get share"),
        (s) => s.status === "exhausted",
        5_000,
      );
      expect(share.requests_used).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "requests_used counts a request the upstream fails, and pause, resume and a terms update never reset it",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-requests-used";
      const lent = await lend(p, [model], { models: [model] });
      mock.setScenario(model, { status: 500 });
      expect((await chat(p.borrower.key, `${lent.share.id}/${model}`)).status).not.toBe(200);
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      expect((await getShare(p, lent.share.id)).requests_used).toBe(1);
      const steps: [string, () => Promise<HttpResult>][] = [
        ["pause", () => changeState(p, lent.share.id, "pause")],
        ["resume", () => changeState(p, lent.share.id, "resume")],
        ["update terms", () => patchShare(p, lent.share.id, { request_limit: 100 })],
      ];
      const used: Record<string, number> = {};
      for (const [what, step] of steps) {
        must(await step(), 200, what);
        used[what] = (await getShare(p, lent.share.id)).requests_used;
      }
      expect(used).toEqual({ pause: 1, resume: 1, "update terms": 1 });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "after ends_at passes, requests get 403 share_expired before upstream and the share is expired",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-expiry";
      const endsAt = Date.now() + 3_000;
      const lent = await lend(p, [model], { models: [model], ends_at: new Date(endsAt).toISOString() });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request before expiry");
      // Expiry is wall-clock time; there is nothing to poll.
      await Bun.sleep(Math.max(0, endsAt + 1_000 - Date.now()));
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_expired");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      await poll(
        "share status expired",
        async () => must(await call("GET", `/shares/${lent.share.id}`, { session: p.lender.session }), 200, "get share"),
        (s) => s.status === "expired",
        5_000,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "before starts_at a share is scheduled and requests get 403 share_scheduled before upstream; at it the share turns active and requests reach upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-scheduled";
      const startsAt = Date.now() + 3_000;
      const lent = await lend(p, [model], { models: [model], starts_at: new Date(startsAt).toISOString() });
      expect(lent.share.status).toBe("scheduled");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_scheduled");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(0);
      await poll("share status active", () => shareStatus(p, lent.share.id), (s) => s === "active", startsAt + STARTS_WITHIN_MS - Date.now());
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request after starts_at");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a paused share rejects requests with 403 share_paused before upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-pause";
      const lent = await lend(p, [model], { models: [model] });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request before pause");
      const paused = must(await call("POST", `/shares/${lent.share.id}/pause`, { session: p.lender.session }), 200, "pause");
      expect(paused.status).toBe("paused");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_paused");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "resuming a paused share restores access: the next request reaches upstream and is billed",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL] });
      must(await changeState(p, lent.share.id, "pause"), 200, "pause");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 403, "share_paused");
      expect(must(await changeState(p, lent.share.id, "resume"), 200, "resume").status).toBe("active");
      const ev = await pricedChat(p, lent.share.id);
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      expect(ev.share_id).toBe(lent.share.id);
      expect(nano(ev.cost)).toBe(PRICED_COST);
    },
    TEST_TIMEOUT_MS,
  );

  test.each(["resume", "pause"])(
    "revoke is terminal: %s after it is 409 and the share stays revoked, 403 share_revoked before upstream",
    async (action) => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = `e2e-enforce-revoked-${action}`;
      const lent = await lend(p, [model], { models: [model] });
      must(await changeState(p, lent.share.id, "revoke"), 200, "revoke");
      expectRejected(await changeState(p, lent.share.id, action), 409);
      expect(await shareStatus(p, lent.share.id)).toBe("revoked");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_revoked");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "unfriending revokes direct shares in both directions: each grantee gets 403 share_revoked before upstream and no longer lists the share in /v1/models",
    async () => {
      const [a, b] = [await newUser(), await newUser()];
      await befriend(a, b);
      const mock = await mockUpstream();
      const model = "e2e-enforce-unfriend";
      const directions: Pair[] = [
        { lender: a, borrower: b },
        { lender: b, borrower: a },
      ];
      const lent = await Promise.all(directions.map((p) => lend(p, [model], { models: [model] })));
      must(await call("DELETE", `/friends/${b.id}`, { session: a.session }), 204, "unfriend");
      for (const [i, p] of directions.entries()) {
        const { share, credential } = lent[i];
        expect(await shareStatus(p, share.id)).toBe("revoked");
        expectFinal(await chat(p.borrower.key, `${share.id}/${model}`), 403, "share_revoked");
        expect(upstreamCalls(mock, credential)).toHaveLength(0);
        const models = must(await call("GET", "/v1/models", { key: p.borrower.key }), 200, "list models").data;
        expect(models.filter((m: Json) => m.id.startsWith(`${share.id}/`))).toEqual([]);
      }
    },
    TEST_TIMEOUT_MS,
  );

  const leavesModels: [string, string, () => Partial<ShareTerms>, (p: Pair, shareId: string) => Promise<unknown>][] = [
    ["paused", "paused", () => ({}), (p, id) => changeState(p, id, "pause")],
    ["revoked", "revoked", () => ({}), (p, id) => changeState(p, id, "revoke")],
    ["switched to ask", "active", () => ({}), (p, id) => updateShare(p, id, { approval_mode: "ask" })],
    ["expired", "expired", () => ({ ends_at: new Date(Date.now() + 3_000).toISOString() }), async () => undefined],
    ["exhausted by request_limit", "exhausted", () => ({ request_limit: 1 }), (p, id) => pricedChat(p, id)],
    [
      "exhausted by usd_limit",
      "exhausted",
      () => ({ usd_limit: usd(1_000_000_000n) }),
      async (p, id) => {
        await pricedChat(p, id);
        await updateShare(p, id, { usd_limit: usd(PRICED_COST) });
      },
    ],
  ];

  test.each(leavesModels)(
    "a share %s is no longer in the grantee's /v1/models, which listed it while active",
    async (_, status, terms, enter) => {
      const p = await pair();
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], ...terms() });
      expect(await sharedModelIds(p, lent.share.id)).toEqual([`${lent.share.id}/${PRICED_MODEL}`]);
      await enter(p, lent.share.id);
      await poll(`share status ${status}`, () => shareStatus(p, lent.share.id), (s) => s === status);
      expect(await sharedModelIds(p, lent.share.id)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a share created as ask is active yet not in the grantee's /v1/models",
    async () => {
      const p = await pair();
      const { provider } = await createMockProvider(p.lender, [PRICED_MODEL]);
      const share = await createShare(p.lender, provider.id, p.borrower, { models: [PRICED_MODEL] }, "ask");
      expect(share.status).toBe("active");
      expect(await sharedModelIds(p, share.id)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a scheduled share is not in the grantee's /v1/models before starts_at, and is once it turns active",
    async () => {
      const p = await pair();
      const startsAt = Date.now() + 3_000;
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], starts_at: new Date(startsAt).toISOString() });
      expect(lent.share.status).toBe("scheduled");
      expect(await sharedModelIds(p, lent.share.id)).toEqual([]);
      await poll("share status active", () => shareStatus(p, lent.share.id), (s) => s === "active", startsAt + STARTS_WITHIN_MS - Date.now());
      expect(await sharedModelIds(p, lent.share.id)).toEqual([`${lent.share.id}/${PRICED_MODEL}`]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "resuming a share paused past its ends_at leaves it expired: 403 share_expired before upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-resume-expired";
      const endsAt = Date.now() + 3_000;
      const lent = await lend(p, [model], { models: [model], ends_at: new Date(endsAt).toISOString() });
      must(await changeState(p, lent.share.id, "pause"), 200, "pause");
      await Bun.sleep(Math.max(0, endsAt + 1_000 - Date.now()));
      const resumed = await changeState(p, lent.share.id, "resume");
      // A share already reported expired refuses the resume; one still reported paused returns as expired.
      expect(resumed.status === 409 ? "409" : `${resumed.status} ${resumed.body?.status}`).toBeOneOf(["409", "200 expired"]);
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_expired");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(0);
      await poll("share status expired", () => shareStatus(p, lent.share.id), (s) => s === "expired", 5_000);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["resume", "active"],
    ["pause", "paused"],
  ])(
    "%s on a share already %s is 409 and leaves it unchanged",
    async (action, status) => {
      const p = await pair();
      const model = `e2e-enforce-noop-${action}`;
      const lent = await lend(p, [model], { models: [model] });
      if (status === "paused") must(await changeState(p, lent.share.id, "pause"), 200, "pause");
      expectRejected(await changeState(p, lent.share.id, action), 409);
      expect(await shareStatus(p, lent.share.id)).toBe(status);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a provider model left out of the share is 403 model_not_allowed before upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const [allowed, withheld] = ["e2e-enforce-allowed", "e2e-enforce-withheld"];
      const lent = await lend(p, [allowed, withheld], { models: [allowed] });
      must(await chat(p.borrower.key, `${lent.share.id}/${allowed}`), 200, "allowed model");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${withheld}`), 403, "model_not_allowed");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  const providerModels = (p: Pair, providerId: string) => ({
    set: (models: string[]) => call("PATCH", `/providers/${providerId}`, { session: p.lender.session, body: { models } }),
    now: async () => must(await call("GET", `/providers/${providerId}`, { session: p.lender.session }), 200, "get provider").models.map((m: Json) => m.id).sort(),
  });
  const shareAction = async (p: Pair, shareId: string, action: string) =>
    must(await call("POST", `/shares/${shareId}/${action}`, { session: p.lender.session }), 200, `${action} share`);

  test(
    "removing a provider model an active or paused share grants is 409 conflict and keeps the models; once the share is revoked it is 200, and a model no share grants is 200",
    async () => {
      const p = await pair();
      const [granted, kept, ungranted] = ["e2e-enforce-granted", "e2e-enforce-also", "e2e-enforce-ungranted"];
      const lent = await lend(p, [granted, kept, ungranted], { models: [granted] });
      const models = providerModels(p, lent.provider.id);
      must(await models.set([granted, kept]), 200, "remove the ungranted model");
      expect(await models.now()).toEqual([kept, granted].sort());

      expectRejected(await models.set([kept]), 409, "conflict");
      expect(await models.now()).toEqual([kept, granted].sort());
      await shareAction(p, lent.share.id, "pause");
      expectRejected(await models.set([kept]), 409, "conflict");
      expect(await models.now()).toEqual([kept, granted].sort());

      await shareAction(p, lent.share.id, "revoke");
      must(await models.set([kept]), 200, "remove the model once its share is revoked");
      expect(await models.now()).toEqual([kept]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a scheduled share also blocks removing the model it grants; an expired share does not",
    async () => {
      const p = await pair();
      const [granted, kept] = ["e2e-enforce-granted-later", "e2e-enforce-also-later"];
      const { provider } = await createMockProvider(p.lender, [granted, kept]);
      const models = providerModels(p, provider.id);
      const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

      const scheduled = await createShare(p.lender, provider.id, p.borrower, { models: [granted], starts_at: inMs(3_600_000), ends_at: inMs(7_200_000) });
      expect(scheduled.status).toBe("scheduled");
      expectRejected(await models.set([kept]), 409, "conflict");
      await shareAction(p, scheduled.id, "revoke");

      const expiring = await createShare(p.lender, provider.id, p.borrower, { models: [granted], ends_at: inMs(4_000) });
      expectRejected(await models.set([kept]), 409, "conflict");
      await poll(
        "the share to expire",
        async () => must(await call("GET", `/shares/${expiring.id}`, { session: p.lender.session }), 200, "get share").status,
        (status) => status === "expired",
        15_000,
      );
      must(await models.set([kept]), 200, "remove the model once its share expired");
      expect(await models.now()).toEqual([kept]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "narrowing a share's models: a removed model is 403 model_not_allowed before upstream, a kept one still works",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const [kept, removed] = ["e2e-enforce-kept", "e2e-enforce-removed"];
      const lent = await lend(p, [kept, removed], { models: [kept, removed] });
      must(await chat(p.borrower.key, `${lent.share.id}/${removed}`), 200, "removed model before the update");
      await updateShare(p, lent.share.id, { models: [kept] });
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${removed}`), 403, "model_not_allowed");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      must(await chat(p.borrower.key, `${lent.share.id}/${kept}`), 200, "kept model after the update");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "switching an active auto share to ask takes effect at once: the next request is 403 share_requires_approval before upstream and /borrow shows the share unusable",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-to-ask";
      const lent = await lend(p, [model], { models: [model] });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request before the update");
      await updateShare(p, lent.share.id, { approval_mode: "ask" });
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_requires_approval");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
      expect(await borrowRows(p.borrower, lent.provider.id)).toEqual([{ usable: false, shareId: lent.share.id }]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "lowering usd_limit to what was spent makes the next request 402 limit_exhausted before upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], usd_limit: usd(1_000_000_000n) });
      expect(nano((await pricedChat(p, lent.share.id)).cost)).toBe(PRICED_COST);
      await updateShare(p, lent.share.id, { usd_limit: usd(PRICED_COST) });
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 402, "limit_exhausted");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["to", 1],
    ["below", 2],
  ] as const)(
    "lowering request_limit %s requests_used makes the next request 402 limit_exhausted before upstream",
    async (_, used) => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-request-limit-lowered";
      const lent = await lend(p, [model], { models: [model], request_limit: 10 });
      for (let i = 0; i < used; i++) must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request before the update");
      await updateShare(p, lent.share.id, { request_limit: 1 });
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 402, "limit_exhausted");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(used);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "raising usd_limit above the spend makes an exhausted share active: the next request reaches upstream and is billed",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const lent = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], usd_limit: usd(1_000_000_000n) });
      await pricedChat(p, lent.share.id);
      expect((await updateShare(p, lent.share.id, { usd_limit: usd(PRICED_COST) })).status).toBe("exhausted");
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 402, "limit_exhausted");
      expect((await updateShare(p, lent.share.id, { usd_limit: usd(1_000_000_000n) })).status).toBe("active");
      expect(nano((await pricedChat(p, lent.share.id)).cost)).toBe(PRICED_COST);
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([
    ["at now", false, () => new Date().toISOString()],
    ["in the past", false, () => new Date(Date.now() - HOUR_MS).toISOString()],
    ["at starts_at", true, (startsAt: string) => startsAt],
  ] as const)(
    "PATCH ends_at %s is 400 validation_failed and leaves the share unchanged",
    async (_, scheduled, endsAt) => {
      const p = await pair();
      const model = "e2e-enforce-ends-invalid";
      const startsAt = new Date(Date.now() + HOUR_MS).toISOString();
      const window = scheduled ? { starts_at: startsAt, ends_at: new Date(Date.now() + 2 * HOUR_MS).toISOString() } : {};
      const lent = await lend(p, [model], { models: [model], ...window });
      const before = await getShare(p, lent.share.id);
      const res = await patchShare(p, lent.share.id, { ends_at: endsAt(startsAt) });
      expectRejected(res, 400, "validation_failed");
      expect(res.body.error.fields?.ends_at).toBeDefined();
      expect(await getShare(p, lent.share.id)).toEqual(before);
    },
    TEST_TIMEOUT_MS,
  );

  test.each(["revoked", "expired"] as const)(
    "a share that is %s cannot be changed: PATCH is 409, also one moving ends_at into the future, and the share stays as it was",
    async (status) => {
      const p = await pair();
      const model = `e2e-enforce-patch-${status}`;
      const endsAt = status === "expired" ? Date.now() + 2_000 : Date.now() + HOUR_MS;
      const lent = await lend(p, [model], { models: [model], ends_at: new Date(endsAt).toISOString() });
      if (status === "revoked") must(await changeState(p, lent.share.id, "revoke"), 200, "revoke");
      const before = await poll(`share status ${status}`, () => getShare(p, lent.share.id), (s) => s.status === status);
      for (const body of [{ request_limit: 10 }, { ends_at: new Date(Date.now() + HOUR_MS).toISOString() }]) {
        expectRejected(await patchShare(p, lent.share.id, body), 409, "conflict");
      }
      expect(await getShare(p, lent.share.id)).toEqual(before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "after a shortened ends_at passes, requests get 403 share_expired before upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-ends-shortened";
      const lent = await lend(p, [model], { models: [model] });
      must(await chat(p.borrower.key, `${lent.share.id}/${model}`), 200, "request before the update");
      const endsAt = Date.now() + 2_000;
      await updateShare(p, lent.share.id, { ends_at: new Date(endsAt).toISOString() });
      await Bun.sleep(Math.max(0, endsAt + 1_000 - Date.now()));
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 403, "share_expired");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "addressing another user's provider by its id is 404, even with a share on it",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-provider";
      const lent = await lend(p, [model], { models: [model] });
      expectFinal(await chat(p.borrower.key, `${lent.provider.id}/${model}`), 404, "not_found");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "using a share granted to someone else is 404",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const model = "e2e-enforce-foreign";
      const other = await newUser();
      await befriend(other, p.lender);
      const lent = await lend({ lender: p.lender, borrower: other }, [model], { models: [model] });
      expectFinal(await chat(p.borrower.key, `${lent.share.id}/${model}`), 404, "not_found");
      expect(upstreamCalls(mock, lent.credential)).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  const capLent = {
    capped: once(async () => lend(await pair(), [CAP_MODEL], { models: [CAP_MODEL], max_output_tokens: OUTPUT_CAP })),
    uncapped: once(async () => lend(await pair(), [CAP_MODEL], { models: [CAP_MODEL] })),
  };

  test.each([
    ["capped", "neither field", OUTPUT_CAP, {}],
    ["capped", "max_tokens below the cap", 40, { max_tokens: 40 }],
    ["capped", "max_tokens above the cap", OUTPUT_CAP, { max_tokens: 250 }],
    ["capped", "only max_completion_tokens above the cap", OUTPUT_CAP, { max_completion_tokens: 250 }],
    ["capped", "both, max_completion_tokens the smaller and below the cap", 40, { max_tokens: 250, max_completion_tokens: 40 }],
    ["capped", "both, max_tokens the smaller and below the cap", 30, { max_tokens: 30, max_completion_tokens: 250 }],
    ["uncapped", "neither field", 4096, {}],
    ["uncapped", "max_tokens above 4096", 5000, { max_tokens: 5000 }],
  ] as const)(
    "%s share: a request with %s reaches the openai_compatible upstream with max_tokens %d",
    async (kind, _, expected, limits) => {
      const p = await pair();
      const mock = await mockUpstream();
      const lent = await capLent[kind]();
      const before = upstreamCalls(mock, lent.credential).length;
      const body = { model: `${lent.share.id}/${CAP_MODEL}`, messages: [{ role: "user", content: "e2e ping" }], ...limits };
      must(await call("POST", "/v1/chat/completions", { key: p.borrower.key, body }), 200, "chat");
      const calls = upstreamCalls(mock, lent.credential);
      expect(calls).toHaveLength(before + 1);
      expect((calls.at(-1)?.body as Json).max_tokens).toBe(expected);
      expect(calls.at(-1)?.body).not.toHaveProperty("max_completion_tokens");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an unknown share or provider id is 404 and reaches no upstream",
    async () => {
      const p = await pair();
      const mock = await mockUpstream();
      const requests = mock.requests.length;
      expectFinal(await chat(p.borrower.key, `e2e_unknown_${randomHex()}/e2e-enforce-unknown`), 404, "not_found");
      expect(mock.requests).toHaveLength(requests);
    },
    TEST_TIMEOUT_MS,
  );
});
