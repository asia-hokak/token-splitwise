import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import plugin from "../../../src/opencode-plugin/src/tui";
import {
  BASE,
  type Json,
  type Pair,
  PRICED_MODEL,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  type User,
  call,
  createMockProvider,
  friendsPair,
  lend,
  listed,
  must,
  poll,
  sendShareRequest,
  within,
} from "../../e2e/helpers";
import { envFor, scriptedTui } from "./helpers";

const ASK_MODEL = "plugin-notifier-ask";

function askFor(borrower: User, providerId: string, model: string) {
  return sendShareRequest(borrower, providerId, { models: [model], ends_at: new Date(Date.now() + 86_400_000).toISOString() });
}

describe.skipIf(!BASE)("the plugin's notifier against the server", () => {
  let pair: Pair;
  let share: Json;
  let request: Json;
  const tui = scriptedTui();
  const lenderTui = scriptedTui();
  let stop: (() => Promise<void> | undefined) | undefined;
  let stopLender: (() => Promise<void> | undefined) | undefined;

  // The plugin's setup reads its config from process.env, as it does inside OpenCode.
  const launch = (user: User, on: typeof tui, { withKey = true } = {}) => {
    Object.assign(process.env, envFor(user));
    if (withKey) process.env.TOKEN_SPLITWISE_API_KEY = user.key;
    else delete process.env.TOKEN_SPLITWISE_API_KEY;
    const stopper = plugin.setup(on.ctx);
    if (!stopper) throw new Error("the plugin did not start its notifier");
    return stopper;
  };
  const start = () => {
    stop = launch(pair.borrower, tui);
  };
  const halt = async () => {
    const stopping = stop?.();
    stop = undefined;
    await within(Promise.resolve(stopping), 5_000, "the notifier to stop");
  };
  const savedId = (on = tui) => (on.stored.get("notifier") as { lastEventId?: string } | undefined)?.lastEventId;
  const newestFirst = (user = pair.borrower) => listed(user, "/notifications");
  const newest = async (user = pair.borrower): Promise<Json> => (await newestFirst(user))[0];
  const toastCount = (n: number, on = tui) =>
    poll(
      `${n} toast(s)`,
      async () => on.toasts.length,
      (length) => length >= n,
    );

  beforeAll(async () => {
    pair = await friendsPair();
    ({ share } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] }));
    const { provider } = await createMockProvider(pair.lender, [ASK_MODEL]);
    request = must(await askFor(pair.borrower, provider.id, ASK_MODEL), 201, "ask for access");
  });

  afterAll(async () => {
    await halt();
    await within(Promise.resolve(stopLender?.()), 5_000, "the lender's notifier to stop");
    delete process.env.TOKEN_SPLITWISE_URL;
    delete process.env.TOKEN_SPLITWISE_SESSION_TOKEN;
    delete process.env.TOKEN_SPLITWISE_API_KEY;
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
      expect(tui.toasts[1]!.message).toBeOneOf(["New share (+1 more)", "Share request accepted (+1 more)"]);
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
      const missed = await poll("the pause notice", newest, (n) => n.kind === "share_changed");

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

  test(
    "toasts the owner a new share request as it happens, and the requester gets no toast",
    async () => {
      const pending = await newest(pair.lender);
      stopLender = launch(pair.lender, lenderTui);
      await toastCount(1, lenderTui);
      await poll(
        "the owner's summary id to be saved",
        async () => savedId(lenderTui),
        (id) => id === pending.id,
      );
      if (!stop) {
        const latest = await newest();
        start();
        await toastCount(1);
        await poll(
          "the requester's summary id to be saved",
          async () => savedId(),
          (id) => id === latest.id,
        );
      }
      const requesterToasts = tui.toasts.length;

      const model = "plugin-notifier-ask-live";
      const { provider } = await createMockProvider(pair.lender, [model]);
      const asked = must(await askFor(pair.borrower, provider.id, model), 201, "ask for access");
      const notice = await poll("the owner's share_request notice", () => newest(pair.lender), (n) => n.id !== pending.id);
      expect([notice.kind, notice.subject]).toEqual(["share_request", { type: "share_request", id: asked.id }]);
      await toastCount(2, lenderTui);
      expect(lenderTui.toasts.slice(1)).toEqual([{ title: notice.title, message: notice.body, variant: "info" }]);

      await Bun.sleep(QUIET_MS);
      expect(tui.toasts.length).toBe(requesterToasts);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an OpenCode start with another account summarises that account's unread instead of resuming the other's position",
    async () => {
      await halt();
      const borrowerPosition = savedId();
      expect(borrowerPosition).toBeDefined();
      const unread = await listed(pair.lender, "/notifications?unread=true");
      expect(unread.length).toBeGreaterThan(0);
      const before = tui.toasts.length;

      stop = launch(pair.lender, tui);
      await toastCount(before + 1);
      expect(tui.toasts[before]).toEqual({
        title: "Token Splitwise",
        message: `${unread.length} unread notification${unread.length === 1 ? "" : "s"}`,
        variant: "info",
      });
      await poll(
        "the lender's own summary id to be saved",
        async () => savedId(),
        (id) => id === unread[0].id,
      );
      await halt();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "with a session token but no API key it says once how to borrow",
    async () => {
      const keyless = scriptedTui();
      const stopKeyless = launch(pair.borrower, keyless, { withKey: false });
      try {
        await toastCount(1, keyless);
        await Bun.sleep(QUIET_MS);
        expect(keyless.toasts.filter((t) => t.message.includes("API key"))).toEqual([
          {
            title: "Token Splitwise",
            message: "To use models shared with you, add an API key in /splitwise → Settings.",
            variant: "info",
          },
        ]);
      } finally {
        await within(Promise.resolve(stopKeyless()), 5_000, "the keyless notifier to stop");
      }
    },
    TEST_TIMEOUT_MS,
  );
});
