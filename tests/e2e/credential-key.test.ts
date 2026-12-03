import { describe, expect, test } from "bun:test";
import {
  BASE,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  borrowableRemaining,
  call,
  chat,
  friendsPair,
  lend,
  mockUpstream,
  must,
  nano,
  newUsageEvent,
  once,
  poll,
  spentOf,
  upstreamCalls,
  usageIds,
  usd,
  type HttpResult,
  type Json,
  type Lent,
  type Pair,
} from "./helpers";

const PHASE = process.env.TS_E2E_KEY_PHASE;
const USD_LIMIT = usd(1_000_000_000n);

if (BASE && !PHASE) console.warn("credential-key.test.ts skipped: run it with tests/scripts/e2e-env.sh --restart-with-new-key");

function stateFile(): string {
  const path = process.env.TS_E2E_STATE_FILE;
  if (!path) throw new Error("TS_E2E_STATE_FILE is unset; run with tests/scripts/e2e-env.sh --restart-with-new-key");
  return path;
}

type State = { pair: Pair; lent: Lent & { share: Json }; spent: string; remaining: string };

const spent = (s: Pick<State, "pair" | "lent">) => spentOf(s.pair.lender, s.lent.share.id);
const remaining = async (s: Pick<State, "pair" | "lent">) => nano(await borrowableRemaining(s.pair.borrower, s.lent.share.id));

async function credentialSet(s: State): Promise<unknown> {
  const items: Json[] = must(await call("GET", "/providers?limit=100", { session: s.pair.lender.session }), 200, "list providers").items;
  return items.find((p) => p.id === s.lent.provider.id)?.credential_set;
}

const viaShare = (s: State) => chat(s.pair.borrower.key, `${s.lent.share.id}/${PRICED_MODEL}`);
const whole = (res: HttpResult) => `${[...res.headers].join("\n")}\n\n${res.text}`;

describe.skipIf(!BASE || PHASE !== "before")("before the server restarts with a new credential key", () => {
  test(
    "a USD-limited share lent at the mock serves one request",
    async () => {
      const pair = await friendsPair();
      const lent = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL], usd_limit: USD_LIMIT });
      const s = { pair, lent };
      must(await chat(pair.borrower.key, `${lent.share.id}/${PRICED_MODEL}`), 200, "chat before the restart");
      const charged = await poll("the request to be charged", () => spent(s), (n) => n > 0n);
      const left = await remaining(s);
      expect(left).toBe(nano(USD_LIMIT) - charged);
      const state: State = { ...s, spent: String(charged), remaining: String(left) };
      await Bun.write(stateFile(), JSON.stringify(state));
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE || PHASE !== "after")("after the server restarts with a new credential key", () => {
  const state = once(async (): Promise<State> => JSON.parse(await Bun.file(stateFile()).text()));
  const usageBeforeRefusal = once(async () => usageIds((await state()).pair.borrower));

  test("the owner's provider shows credential_set false", async () => {
    expect(await credentialSet(await state())).toBe(false);
  });

  test(
    "/v1 via the share is 502 credential_unavailable, reaches no upstream and leaks nothing",
    async () => {
      const s = await state();
      const mock = await mockUpstream();
      await usageBeforeRefusal();
      const res = await viaShare(s);
      expect(res.status).toBe(502);
      expect(res.body?.error?.code).toBe("credential_unavailable");
      expect(res.headers.get("x-should-retry")).toBe("false");
      expect(mock.requests).toEqual([]);
      expect(whole(res)).not.toContain(s.lent.credential);
      expect(whole(res)).not.toContain(new URL(mock.url).host);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the refused request leaves spent unchanged and releases its reservation",
    async () => {
      const s = await state();
      expect(await spent(s)).toBe(BigInt(s.spent));
      await poll("remaining to be fully restored", () => remaining(s), (n) => n === BigInt(s.remaining));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "re-entering the credential with PATCH restores it",
    async () => {
      const s = await state();
      const mock = await mockUpstream();
      const patched = await call("PATCH", `/providers/${s.lent.provider.id}`, {
        session: s.pair.lender.session,
        body: { credential: s.lent.credential },
      });
      expect(must(patched, 200, "re-enter the credential").credential_set).toBe(true);
      expect(patched.text).not.toContain(s.lent.credential);
      expect(await credentialSet(s)).toBe(true);
      must(await viaShare(s), 200, "chat after re-entering the credential");
      expect(upstreamCalls(mock, s.lent.credential)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the refused request records no usage: the request after the PATCH is the only new event",
    async () => {
      const s = await state();
      const event = await newUsageEvent(s.pair.borrower, await usageBeforeRefusal(), (e) => e.outcome === "completed");
      expect(event.share_id).toBe(s.lent.share.id);
    },
    TEST_TIMEOUT_MS,
  );
});
