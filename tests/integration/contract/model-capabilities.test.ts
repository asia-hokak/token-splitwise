import { describe, expect, test } from "bun:test";
import { BASE, call, createApiKey, createProvider, expectStatus, rand, registerUser } from "../../security/helpers";
import { deref, operations, validate } from "./schema";

const KNOWN = "claude-opus-5-5";

describe.skipIf(!BASE)("GET /v1/models capabilities", () => {
  test("a model the server knows carries capabilities; an unknown one has no capabilities key", async () => {
    const owner = await registerUser();
    const unknown = `caps-unknown-${rand()}`;
    const provider = await createProvider(owner, { kind: "anthropic", models: [KNOWN, unknown] });
    const key = await createApiKey(owner);

    const res = await call("GET", "/v1/models", { token: key.secret });
    expectStatus(res, 200);
    const op = operations().find((o) => o.method === "get" && o.path === "/v1/models");
    if (!op) throw new Error("GET /v1/models is not in the contract");
    expect(validate(deref(op.spec.responses["200"]).content["application/json"].schema, res.body)).toEqual([]);

    const item = (model: string) => res.body.data.find((m: { id: string }) => m.id === `${provider.id}/${model}`);
    expect(item(KNOWN)?.capabilities).toEqual({ tools: true, image_input: true, context_tokens: 1_000_000, max_output_tokens: 128_000 });
    expect(item(unknown)).toBeDefined();
    expect(Object.hasOwn(item(unknown), "capabilities")).toBe(false);
  });
});
