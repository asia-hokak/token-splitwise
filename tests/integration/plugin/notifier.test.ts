import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import plugin from "../../../src/opencode-plugin/src/tui";
import {
  type Json,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  createMockProvider,
  friendsPair,
  lend,
  must,
  poll,
  within,
} from "../../e2e/helpers";
import { envFor, scriptedTui } from "./helpers";

const ASK_MODEL = "plugin-notifier-ask";

describe.skipIf(!process.env.TS_E2E_BASE_URL)("the plugin's notifier against the server", () => {
  let pair: Pair;
  let share: Json;
  let request: Json;
  const tui = scriptedTui();
  let stop: (() => Promise<void> | undefined) | undefined;

  // The plugin's setup reads its config from process.env, as it does inside OpenCode.
  const start = () => {
    Object.assign(process.env, envFor(pair.borrower));
    stop = plugin.setup(tui.ctx);
    if (!stop) throw new Error("the plugin did not start its notifier");
  };
  const halt = async () => {
    const stopping = stop?.();
    stop = undefined;
    await within(Promise.resolve(stopping), 5_000, "the notifier to stop");
  };
  const savedId = () => (tui.stored.get("notifier") as { lastEventId?: string } | undefined)?.lastEventId;
  const newestFirst = async (): Promise<Json[]> =>
    must(await call("GET", "/notifications?limit=100", { session: pair.borrower.session }), 200, "list notifications").items;
  const newest = async (): Promise<Json> => (await newestFirst())[0];
  const toastCount = (n: number) =>
    poll(
      `${n} toast(s)`,
      async () => tui.toasts.length,
      (length) => length >= n,
    );

  beforeAll(async () => {
    pair = await friendsPair();
    ({ share } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] }));
    const { provider } = await createMockProvider(pair.lender, [ASK_MODEL]);
    request = must(
      await call("POST", "/share-requests", {
        session: pair.borrower.session,
        headers: { "idempotency-key": crypto.randomUUID() },
        body: { provider_id: provider.id, terms: { models: [ASK_MODEL], ends_at: new Date(Date.now() + 86_400_000).toISOString() } },
      }),
      201,
      "ask for access",
    );
  });

  afterAll(async () => {
    await halt();
    delete process.env.TOKEN_SPLITWISE_URL;
    delete process.env.TOKEN_SPLITWISE_SESSION_TOKEN;
  });

  test(
    "summarises the unread friend accept and share on start, then toasts the lender's accept as it happens",
    async () => {
      const created = await newest();
      expect(created.kind).toBe("share_created");
      start();
      await toastCount(1);
      expect(tui.toasts[0]).toEqual({ title: "Token Splitwise", message: "2 unread notifications", variant: "info" });
      await poll(
        "the summary's id to be saved",
        async () => savedId(),
        (id) => id === created.id,
      );

      must(await call("POST", `/share-requests/${request.id}/accept`, { session: pair.lender.session }), 200, "accept request");
      await toastCount(2);
      const all = await newestFirst();
      const since = all.slice(
        0,
        all.findIndex((n) => n.id === created.id),
      );
      expect(since.map((n) => n.kind).sort()).toEqual(["share_created", "share_request_decided"]);
      expect(tui.toasts.slice(1)).toEqual([{ title: "Token Splitwise", message: expect.any(String), variant: "info" }]);
      // /events may deliver either one first: it allows up to 10 s out of id order.
      expect(tui.toasts[1].message).toBeOneOf(["New share (+1 more)", "Share request accepted (+1 more)"]);
      await poll(
        "the accept's ids to be saved",
        async () => savedId(),
        (id) => id === since[0].id,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "after a restart from the saved id it replays the notification missed while stopped",
    async () => {
      await halt();
      const before = tui.toasts.length;
      must(await call("POST", `/shares/${share.id}/pause`, { session: pair.lender.session }), 200, "pause share");
      const missed = await newest();
      expect(missed.kind).toBe("share_changed");

      start();
      await toastCount(before + 1);
      expect(tui.toasts.slice(before)).toEqual([{ title: missed.title, message: missed.body, variant: "info" }]);
      await poll(
        "the replayed id to be saved",
        async () => savedId(),
        (id) => id === missed.id,
      );
    },
    TEST_TIMEOUT_MS,
  );
});
