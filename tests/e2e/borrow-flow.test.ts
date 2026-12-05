import { describe, expect, test } from "bun:test";
import {
  BASE,
  INPUT_TOKEN_NANO,
  PRICED_COST,
  PRICED_MODEL,
  PRICED_USAGE,
  PROBE_TERMS,
  TEST_TIMEOUT_MS,
  befriend,
  borrowPriced,
  borrowRows,
  borrowableRemaining,
  call,
  chat,
  createMockProvider,
  createShare,
  friendsPair,
  lend,
  listed,
  mockUpstream,
  must,
  nano,
  newUser,
  once,
  openProbeStream,
  openStream,
  poll,
  probeReservation,
  randomHex,
  readSSE,
  resolvedUsageEvent,
  spentOf,
  streamedText,
  upstreamCalls,
  usageIds,
  usd,
  within,
} from "./helpers";

const CHAT_MODEL = "e2e-borrow-chat";
const STREAM_MODEL = "e2e-borrow-stream";
const UNSHARED_MODEL = "e2e-borrow-unshared";
const LIMIT = 1_000_000_000n;

describe.skipIf(!BASE)("borrow flow", () => {
  const lender = once(newUser);
  const borrower = once(newUser);

  const keyIssued = once(async () => {
    const user = await borrower();
    const created = must(await call("POST", "/me/api-keys", { session: user.session, body: { name: "flow" } }), 201, "create key");
    const listed = must(await call("GET", "/me/api-keys", { session: user.session }), 200, "list keys");
    return { created, listed };
  });
  const provider = once(async () => createMockProvider(await lender(), [CHAT_MODEL, STREAM_MODEL, UNSHARED_MODEL]));
  const friendship = once(async () => befriend(await borrower(), await lender()));
  const share = once(async () => {
    await friendship();
    const { provider: p } = await provider();
    return createShare(await lender(), p.id, await borrower(), { models: [CHAT_MODEL, STREAM_MODEL] });
  });

  test(
    "a proxy key secret starts with tsk_ and is never listed again",
    async () => {
      const { created, listed } = await keyIssued();
      expect(created.secret.startsWith("tsk_")).toBe(true);
      const item = listed.items.find((k: { id: string }) => k.id === created.id);
      expect(item).toBeDefined();
      expect(item.secret).toBeUndefined();
      expect(created.secret.startsWith(item.prefix)).toBe(true);
      expect(item.prefix.length).toBeLessThan(created.secret.length);
      expect(JSON.stringify(listed)).not.toContain(created.secret);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a provider's credential is write-only",
    async () => {
      const { provider: created, credential } = await provider();
      expect(created.credential_set).toBe(true);
      expect(JSON.stringify(created)).not.toContain(credential);
      const fetched = await call("GET", `/providers/${created.id}`, { session: (await lender()).session });
      must(fetched, 200, "get provider");
      expect(fetched.text).not.toContain(credential);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an accepted friend request makes both users friends",
    async () => {
      const accepted = await friendship();
      const [a, b] = [await borrower(), await lender()];
      expect(accepted.status).toBe("accepted");
      const aFriends = must(await call("GET", "/friends", { session: a.session }), 200, "A friends").items;
      const bFriends = must(await call("GET", "/friends", { session: b.session }), 200, "B friends").items;
      expect(aFriends.map((f: { user: { id: string } }) => f.user.id)).toContain(b.id);
      expect(bFriends.map((f: { user: { id: string } }) => f.user.id)).toContain(a.id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an auto share to a friend is active and usable in /borrow",
    async () => {
      const s = await share();
      const { provider: p } = await provider();
      expect(s.status).toBe("active");
      const items = must(await call("GET", "/borrow", { session: (await borrower()).session }), 200, "GET /borrow").items;
      const entry = items.find((i: { provider: { id: string } }) => i.provider.id === p.id);
      expect(entry).toBeDefined();
      expect(entry.usable).toBe(true);
      expect(entry.share?.id).toBe(s.id);
      expect(entry.owner.id).toBe((await lender()).id);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/v1/models lists exactly the shared models as <share_id>/<model>, named after the lender and their provider",
    async () => {
      const [s, { provider: p }, l] = [await share(), await provider(), await lender()];
      const models = must(await call("GET", "/v1/models", { key: (await borrower()).key }), 200, "GET /v1/models");
      const ids: string[] = models.data.map((m: { id: string }) => m.id);
      expect(models.object).toBe("list");
      expect(ids).toContain(`${s.id}/${CHAT_MODEL}`);
      expect(ids).toContain(`${s.id}/${STREAM_MODEL}`);
      expect(ids.filter((id) => id.endsWith(`/${UNSHARED_MODEL}`))).toEqual([]);
      const shared = models.data.filter((m: { id: string }) => m.id.startsWith(`${s.id}/`));
      expect(shared).toHaveLength(2);
      for (const m of shared) {
        expect(m).toMatchObject({ own: false, owned_by: l.handle, provider_display_name: p.display_name });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/v1/models marks the caller's own provider as own, named after the caller and the provider",
    async () => {
      const [{ provider: p }, l] = [await provider(), await lender()];
      const models = must(await call("GET", "/v1/models", { key: l.key }), 200, "lender GET /v1/models");
      const own = models.data.filter((m: { id: string }) => m.id.startsWith(`${p.id}/`));
      expect(own.map((m: { id: string }) => m.id).sort()).toEqual([CHAT_MODEL, STREAM_MODEL, UNSHARED_MODEL].map((m) => `${p.id}/${m}`).sort());
      for (const m of own) {
        expect(m).toMatchObject({ own: true, owned_by: l.handle, provider_display_name: p.display_name });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a non-stream completion returns the mock reply and reaches upstream with the provider credential and bare model",
    async () => {
      const [s, mock, { credential }, a] = [await share(), await mockUpstream(), await provider(), await borrower()];
      const reply = `e2e-reply-${randomHex()}`;
      mock.setScenario(CHAT_MODEL, { content: reply, usage: { prompt_tokens: 10, completion_tokens: 5 } });
      const before = upstreamCalls(mock, credential).length;

      const completion = must(await chat(a.key, `${s.id}/${CHAT_MODEL}`), 200, "chat completion");
      expect(completion.object).toBe("chat.completion");
      expect(completion.choices[0].message.role).toBe("assistant");
      expect(completion.choices[0].message.content).toBe(reply);

      const forwarded = upstreamCalls(mock, credential).slice(before);
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].method).toBe("POST");
      expect(forwarded[0].path).toBe("/v1/chat/completions");
      expect((forwarded[0].body as { model: string }).model).toBe(CHAT_MODEL);
      const sentHeaders = JSON.stringify(forwarded[0].headers);
      expect(sentHeaders).not.toContain(a.key);
      expect(sentHeaders).not.toContain("tsk_");
      expect(sentHeaders).not.toContain(a.session.bearer);
      expect(forwarded[0].headers.cookie).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a stream completion relays the mock's chunks and ends with [DONE]",
    async () => {
      const [s, mock, { credential }, a] = [await share(), await mockUpstream(), await provider(), await borrower()];
      const reply = `e2e-stream-${randomHex()}`;
      mock.setScenario(STREAM_MODEL, { content: reply, usage: { prompt_tokens: 10, completion_tokens: 5 } });
      const before = upstreamCalls(mock, credential).length;

      const controller = new AbortController();
      try {
        const res = await openStream(a.key, `${s.id}/${STREAM_MODEL}`, controller.signal);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        const stream = await within(readSSE(res), 15_000, "the stream to end");
        expect(stream.error).toBeUndefined();
        expect(stream.done).toBe(true);
        expect(streamedText(stream)).toBe(reply);
      } finally {
        controller.abort();
      }

      const forwarded = upstreamCalls(mock, credential).slice(before);
      expect(forwarded).toHaveLength(1);
      expect((forwarded[0].body as { model: string; stream: boolean }).model).toBe(STREAM_MODEL);
      expect((forwarded[0].body as { stream: boolean }).stream).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow shows an active share's exact ends_at, its limits and the requests used so far",
    async () => {
      const p = await friendsPair();
      const endsAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_000).toISOString();
      const { share } = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], ends_at: endsAt, request_limit: 5, usd_limit: usd(1_000_000_000n) });
      for (const n of [1, 2]) must(await chat(p.borrower.key, `${share.id}/${PRICED_MODEL}`), 200, `request ${n}`);
      const entry = (await listed(p.borrower, "/borrow")).find((b) => b.share?.id === share.id);
      expect(Date.parse(entry?.share.terms.ends_at)).toBe(Date.parse(endsAt));
      expect(entry?.share.terms.request_limit).toBe(5);
      expect(nano(entry?.share.terms.usd_limit)).toBe(1_000_000_000n);
      expect(entry?.share.requests_used).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow lists a visible provider you hold no share on without a share",
    async () => {
      const p = await friendsPair();
      const { provider } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const entries = (await listed(p.borrower, "/borrow")).filter((b) => b.provider.id === provider.id);
      expect(entries).toHaveLength(1);
      expect(entries[0]).not.toHaveProperty("share");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow lists each of two usable shares, newest first, and only the older once the newest is revoked",
    async () => {
      const p = await friendsPair();
      const { provider } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const older = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL] });
      const newer = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL] });
      expect(await borrowRows(p.borrower, provider.id)).toEqual([
        { usable: true, shareId: newer.id },
        { usable: true, shareId: older.id },
      ]);

      must(await call("POST", `/shares/${newer.id}/revoke`, { session: p.lender.session }), 200, "revoke the newer share");
      expect(await borrowRows(p.borrower, provider.id)).toEqual([{ usable: true, shareId: older.id }]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow gives each usable share of one provider its own remaining",
    async () => {
      const p = await friendsPair();
      const { provider } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const older = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL], usd_limit: usd(2n * LIMIT) });
      const newer = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL], usd_limit: usd(3n * LIMIT) });
      const rows = (await listed(p.borrower, "/borrow")).filter((b) => b.provider.id === provider.id);
      expect(rows.map((b) => [b.share?.id, b.remaining])).toEqual([
        [newer.id, usd(3n * LIMIT)],
        [older.id, usd(2n * LIMIT)],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow lists usable items before a newer provider you hold no share on",
    async () => {
      const p = await friendsPair();
      const { share } = await lend(p, [CHAT_MODEL], { models: [CHAT_MODEL] });
      const { provider: unshared } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const rows = (await listed(p.borrower, "/borrow")).map((b) => ({ usable: b.usable, shareId: b.share?.id, providerId: b.provider.id }));
      expect(rows).toEqual([
        { usable: true, shareId: share.id, providerId: share.provider.id },
        { usable: false, shareId: undefined, providerId: unshared.id },
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow pages per item: limit=1 walks each usable share and the unshared provider once",
    async () => {
      const p = await friendsPair();
      const { provider } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const older = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL] });
      const newer = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL] });
      const { provider: unshared } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const walked: (string | undefined)[][] = [];
      let cursor: string | null = null;
      do {
        const query: string = cursor === null ? "/borrow?limit=1" : `/borrow?limit=1&cursor=${encodeURIComponent(cursor)}`;
        const page = must(await call("GET", query, { session: p.borrower.session }), 200, `GET ${query}`);
        expect(page.items).toHaveLength(1);
        walked.push([page.items[0].provider.id, page.items[0].share?.id]);
        cursor = page.next_cursor;
      } while (cursor !== null && walked.length < 5);
      expect(walked).toEqual([
        [provider.id, newer.id],
        [provider.id, older.id],
        [unshared.id, undefined],
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/v1/models gives each share's models its ends_at and usd_limit, usd_limit only when capped, neither for your own provider",
    async () => {
      const p = await friendsPair();
      const { provider } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const hour = Math.floor(Date.now() / 1000) * 1000 + 3_600_000;
      const cappedEnd = new Date(hour).toISOString();
      const uncappedEnd = new Date(hour + 3_600_000).toISOString();
      const capped = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL], ends_at: cappedEnd, usd_limit: usd(LIMIT / 2n) });
      const uncapped = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL], ends_at: uncappedEnd });

      const borrowed = must(await call("GET", "/v1/models", { key: p.borrower.key }), 200, "borrower GET /v1/models").data;
      const byId = new Map(borrowed.map((m: { id: string }) => [m.id, m]));
      const cappedModel = byId.get(`${capped.id}/${CHAT_MODEL}`);
      const uncappedModel = byId.get(`${uncapped.id}/${CHAT_MODEL}`);
      expect(Date.parse(cappedModel?.ends_at)).toBe(Date.parse(cappedEnd));
      expect(cappedModel?.usd_limit).toEqual(usd(LIMIT / 2n));
      expect(Date.parse(uncappedModel?.ends_at)).toBe(Date.parse(uncappedEnd));
      expect(uncappedModel).not.toHaveProperty("usd_limit");

      const own = must(await call("GET", "/v1/models", { key: p.lender.key }), 200, "lender GET /v1/models").data;
      const ownModel = own.find((m: { id: string }) => m.id === `${provider.id}/${CHAT_MODEL}`);
      expect(ownModel).toMatchObject({ own: true });
      expect(ownModel).not.toHaveProperty("ends_at");
      expect(ownModel).not.toHaveProperty("usd_limit");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow carries an older usable share over a newer ask share",
    async () => {
      const p = await friendsPair();
      const { provider } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const usable = await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL] });
      await createShare(p.lender, provider.id, p.borrower, { models: [CHAT_MODEL] }, "ask");
      expect(await borrowRows(p.borrower, provider.id)).toEqual([{ usable: true, shareId: usable.id }]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow has no remaining for an uncapped share nor for a provider you hold no share on",
    async () => {
      const p = await friendsPair();
      const { share } = await lend(p, [CHAT_MODEL], { models: [CHAT_MODEL] });
      const { provider: unshared } = await createMockProvider(p.lender, [CHAT_MODEL]);
      const entries = await listed(p.borrower, "/borrow");
      const uncapped = entries.find((b) => b.share?.id === share.id);
      const notShared = entries.find((b) => b.provider.id === unshared.id);
      expect(uncapped).toMatchObject({ usable: true });
      expect(notShared).toMatchObject({ usable: false });
      expect(notShared).not.toHaveProperty("share");
      expect(uncapped).not.toHaveProperty("remaining");
      expect(notShared).not.toHaveProperty("remaining");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow remaining on a capped share is usd_limit minus spent after a priced request",
    async () => {
      const p = await friendsPair();
      const { share } = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], usd_limit: usd(LIMIT) });
      await borrowPriced(p.borrower, share.id, PRICED_USAGE);
      expect(await spentOf(p.lender, share.id)).toBe(PRICED_COST);
      expect(await borrowableRemaining(p.borrower, share.id)).toEqual(usd(LIMIT - PRICED_COST));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow remaining holds back an in-flight request's reservation, then holds back only its priced cost once it finishes",
    async () => {
      const p = await friendsPair();
      const mock = await mockUpstream();
      const { spent: reservation } = await probeReservation(p);
      const limit = 2n * reservation;
      const lent = await lend(p, [PRICED_MODEL], { ...PROBE_TERMS, usd_limit: usd(limit) });
      mock.setScenario(PRICED_MODEL, { headerDelayMs: 3_000, usage: PRICED_USAGE });
      const seen = await usageIds(p.borrower);
      const pending = openProbeStream(p.borrower.key, lent.share.id, AbortSignal.timeout(15_000));
      await poll("the stream reaching the upstream", async () => upstreamCalls(mock, lent.credential), (calls) => calls.length > 0);
      const during = await borrowableRemaining(p.borrower, lent.share.id);
      const res = await pending;
      expect(res.status).toBe(200);
      expect((await readSSE(res)).done).toBe(true);
      await resolvedUsageEvent(p.borrower, seen, PRICED_MODEL);
      expect(during).toEqual(usd(limit - reservation));
      expect(await spentOf(p.lender, lent.share.id)).toBe(PRICED_COST);
      expect(await borrowableRemaining(p.borrower, lent.share.id)).toEqual(usd(limit - PRICED_COST));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "/borrow remaining is exactly 0, never negative, once a request's priced cost overshoots usd_limit",
    async () => {
      const p = await friendsPair();
      const { share } = await lend(p, [PRICED_MODEL], { models: [PRICED_MODEL], usd_limit: usd(LIMIT) });
      await borrowPriced(p.borrower, share.id, { prompt_tokens: Number(LIMIT / INPUT_TOKEN_NANO) + 1, completion_tokens: 0 });
      expect(await spentOf(p.lender, share.id)).toBeGreaterThan(LIMIT);
      expect(await borrowableRemaining(p.borrower, share.id)).toEqual({ amount: "0", currency: "USD" });
    },
    TEST_TIMEOUT_MS,
  );
});
