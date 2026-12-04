import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import plugin, { type CatalogModel, type ModelRef } from "../../../src/opencode-plugin/src/tui";
import {
  BASE,
  type Json,
  type Pair,
  QUIET_MS,
  TEST_TIMEOUT_MS,
  call,
  createMockProvider,
  createShare,
  displayName,
  friendsPair,
  lend,
  must,
  poll,
  within,
} from "../../e2e/helpers";
import { envFor, scriptedTui } from "./helpers";

const LISTED_MODEL = "plugin-fallback-listed";
const ASK_MODEL = "plugin-fallback-ask";

describe.skipIf(!BASE)("the plugin's model-fallback warning against the server", () => {
  let pair: Pair;
  let listed: ModelRef;
  let unlisted: ModelRef;
  let catalog: CatalogModel[];
  let stop: (() => Promise<void> | undefined) | undefined;

  beforeAll(async () => {
    pair = await friendsPair();
    const { share } = await lend(pair, [LISTED_MODEL], { models: [LISTED_MODEL] });
    const { provider } = await createMockProvider(pair.lender, [ASK_MODEL]);
    const askShare = await createShare(pair.lender, provider.id, pair.borrower, { models: [ASK_MODEL] }, "ask");
    listed = { providerID: "token-splitwise", id: `${share.id}/${LISTED_MODEL}` };
    unlisted = { providerID: "token-splitwise", id: `${askShare.id}/${ASK_MODEL}` };
    const models = must(await call("GET", "/v1/models", { key: pair.borrower.key }), 200, "list models").data;
    catalog = models.map((m: Json) => ({ providerID: "token-splitwise", id: m.id, name: m.id }));
  });

  afterEach(async () => {
    await within(Promise.resolve(stop?.()), 5_000, "the plugin to stop");
    stop = undefined;
  });

  afterAll(() => {
    delete process.env.TOKEN_SPLITWISE_URL;
    delete process.env.TOKEN_SPLITWISE_SESSION_TOKEN;
  });

  const startWith = (configured: ModelRef) => {
    const tui = scriptedTui([], { config: [{ type: "document", info: { model: `${configured.providerID}/${configured.id}` } }], models: catalog });
    Object.assign(process.env, envFor(pair.borrower));
    stop = plugin.setup(tui.ctx);
    return {
      step: (sessionID: string, model: ModelRef) => tui.emit("session.step.started", { data: { sessionID, agent: "build", model } }),
      warnings: () => tui.toasts.filter((t) => t.variant === "warning"),
    };
  };

  test(
    "warns once per session, naming the model and its lender, when OpenCode runs another model than an unlisted configured one",
    async () => {
      const { step, warnings } = startWith(unlisted);
      step("session-a", listed);
      await poll("the fallback warning", async () => warnings().length, (n) => n > 0);
      step("session-a", listed);
      await Bun.sleep(QUIET_MS);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]!.message).toContain(`${ASK_MODEL} from ${await displayName(pair.lender)}`);

      step("session-b", listed);
      await poll("a warning for the second session", async () => warnings().length, (n) => n > 1);
      await Bun.sleep(QUIET_MS);
      expect(warnings()).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "does not warn when the configured model is listed",
    async () => {
      const { step, warnings } = startWith(listed);
      step("session-a", unlisted);
      await Bun.sleep(QUIET_MS);
      expect(warnings()).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
