import { describe, expect, test } from "bun:test";
import { type ModelInfo, type PluginContext, setupProvider } from "../../../src/opencode-plugin/src/server";
import { BASE, befriend, createApiKey, createProvider, createShare, rand, registerUser } from "../../security/helpers";

// Imports only helpers that never reach /chat/completions: tests/guards/no-real-upstream.test.ts
// refuses a file that both creates an anthropic provider and can send chat.
describe.skipIf(!BASE)("the plugin's model capabilities against the server", () => {
  test("gives a model the server's table knows that table's limits, and an unknown model the plugin's defaults", async () => {
    const known = "claude-opus-5-5";
    const unknown = `plugin-caps-${rand()}`;
    const [lender, borrower] = [await registerUser(), await registerUser()];
    await befriend(borrower, lender);
    const provider = await createProvider(lender, { kind: "anthropic", models: [known, unknown] });
    const share = await createShare(lender, provider.id, { type: "user", id: borrower.id }, { models: [known, unknown] });
    const key = await createApiKey(borrower);

    const added: (readonly ModelInfo[])[] = [];
    const ctx: PluginContext = {
      options: {},
      session: { hook: async () => ({ dispose: async () => {} }) },
      provider: { transform: async (edit) => edit({ add: ({ models }) => void added.push(models) }), reload: async () => {} },
      rpc: { register: async () => {} },
    };
    (await setupProvider(ctx, { TOKEN_SPLITWISE_URL: BASE, TOKEN_SPLITWISE_API_KEY: key.secret }, fetch))();
    // The own provider (empty for this borrower), then the borrowed one.
    expect(added.map((models) => models.length)).toEqual([0, 2]);

    const textAndImage = { tools: true, input: ["text", "image"], output: ["text"] };
    expect(Object.fromEntries(added[1]!.map((m) => [m.id, { capabilities: m.capabilities, limit: m.limit }]))).toEqual({
      [`${share.id}/${known}`]: { capabilities: textAndImage, limit: { context: 1_000_000, output: 128_000 } },
      [`${share.id}/${unknown}`]: { capabilities: textAndImage, limit: { context: 200_000, output: 32_000 } },
    });
  });
});
