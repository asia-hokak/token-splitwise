import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { GuiToast } from "../../../src/opencode-plugin/src/gui-feed";
import plugin, { type PluginContext } from "../../../src/opencode-plugin/src/server";
import {
  BASE,
  type Pair,
  TEST_TIMEOUT_MS,
  createMockProvider,
  friendsPair,
  listed,
  must,
  poll,
  sendShareRequest,
} from "../../e2e/helpers";
import { envFor } from "./helpers";

type Pull = (input: unknown) => Promise<{ seq: number; toasts: GuiToast[] }>;

describe.skipIf(!BASE)("the server half's desktop toast feed against the server", () => {
  let pair: Pair;
  let pull: Pull | undefined;
  let stop: (() => void) | undefined;
  const emitted: GuiToast[] = [];

  const ctx: PluginContext = {
    options: {},
    session: { hook: async () => ({ dispose: async () => {} }) },
    provider: { transform: async () => ({}), reload: async () => {} },
    rpc: {
      register: async (_definition, handlers) => {
        pull = handlers.toasts;
        return { events: { emit: async (_name, toast) => void emitted.push(toast) } };
      },
    },
  };

  beforeAll(async () => {
    pair = await friendsPair();
    Object.assign(process.env, envFor(pair.lender), { TOKEN_SPLITWISE_API_KEY: pair.lender.key });
    stop = await plugin.setup(ctx);
  });

  afterAll(() => {
    stop?.();
    delete process.env.TOKEN_SPLITWISE_URL;
    delete process.env.TOKEN_SPLITWISE_SESSION_TOKEN;
    delete process.env.TOKEN_SPLITWISE_API_KEY;
  });

  test(
    "a share request to the plugin's user reaches the queue a window reads, with its id for attention",
    async () => {
      if (!pull) throw new Error("the server half registered no toasts RPC");
      const first = await pull({});
      expect(first.toasts).toEqual([]);
      // The friend request is unread, so the stream resumes after it and cannot miss the ask.
      await poll("the unread summary", async () => emitted.length, (n) => n >= 1);
      expect(emitted[0]).toMatchObject({ message: "1 unread notification", variant: "info" });
      expect(emitted[0]?.notify).toBeUndefined();

      const model = "plugin-gui-feed-ask";
      const { provider } = await createMockProvider(pair.lender, [model]);
      const asked = must(
        await sendShareRequest(pair.borrower, provider.id, {
          models: [model],
          ends_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
        201,
        "ask for access",
      );
      const notice = await poll(
        "the owner's share_request notice",
        async () => (await listed(pair.lender, "/notifications"))[0],
        (n) => n?.subject?.id === asked.id,
      );
      expect([notice.kind, notice.subject]).toEqual(["share_request", { type: "share_request", id: asked.id }]);

      const queued = await poll(
        "the share request in the queue",
        async () => (await pull!({ after: first.seq })).toasts,
        (toasts) => toasts.some((toast) => toast.notify === notice.id),
      );
      const toast = queued.find((item) => item.notify === notice.id);
      expect(toast).toEqual({ seq: expect.any(Number), title: notice.title, message: notice.body, variant: "info", notify: notice.id });
      expect(emitted).toContainEqual(toast);
      expect(JSON.stringify(queued)).not.toContain(pair.lender.session.bearer);
    },
    TEST_TIMEOUT_MS,
  );
});
