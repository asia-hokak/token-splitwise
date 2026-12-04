// Contract (/v1): the server never logs request or response bodies, credentials, passwords, session tokens or API keys.
import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { BASE, befriend, call, createApiKey, createShare, expectNotFound, expectStatus, rand, registerUser, type User } from "./helpers";
import { sharedMockUpstream } from "../mocks/upstream";

const SERVER_LOG = process.env.TS_E2E_SERVER_LOG;
const M_OK = `sec-log-ok-${rand()}`;
const M_FAIL = `sec-log-fail-${rand()}`;

function marker(kind: string): string {
  return `${kind}-${crypto.randomUUID()}`;
}

function chatBody(model: string, prompt: string, stream = false) {
  return { model, stream, messages: [{ role: "user", content: prompt }] };
}

async function streamText(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("data: [DONE]")) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

async function settledSize(path: string): Promise<number> {
  let size = statSync(path).size;
  for (let unchanged = 0, polls = 0; unchanged < 3 && polls < 50; polls++) {
    await Bun.sleep(100);
    const next = statSync(path).size;
    unchanged = next === size ? unchanged + 1 : 0;
    size = next;
  }
  return size;
}

describe.skipIf(!BASE || !SERVER_LOG)("the server log at debug level", () => {
  test("holds no prompt, reply, password, credential or token after every path that carries one", async () => {
    const mock = await sharedMockUpstream();
    const m = {
      "register password": marker("pw"),
      "wrong login password": marker("pw"),
      "wrong current password": marker("pw"),
      "new password": marker("pw"),
      "rejected provider credential": marker("cred"),
      credential: marker("cred"),
      "patched credential": marker("cred"),
      prompt: marker("prompt"),
      "stream prompt": marker("prompt"),
      "unknown-model prompt": marker("prompt"),
      "malformed-body prompt": marker("prompt"),
      "upstream-failure prompt": marker("prompt"),
      reply: marker("reply"),
      "stream reply": marker("reply"),
      "upstream error body": marker("reply"),
    };
    mock.setScenario(M_FAIL, {
      status: 500,
      errorBody: JSON.stringify({ error: { message: m["upstream error body"], type: "server_error" } }),
    });
    const logStart = statSync(SERVER_LOG!).size;

    const lender = await registerUser();
    const handle = `sec_${rand()}`;
    const registered = await call("POST", "/auth/register", {
      body: { handle, display_name: handle, password: m["register password"], session_mode: "bearer" },
    });
    expectStatus(registered, 201);
    const borrower: User = { id: registered.body.user.id, handle, password: m["new password"], token: registered.body.token };
    expectStatus(await call("POST", "/auth/login", { body: { handle, password: m["wrong login password"] } }), 401);
    expectStatus(
      await call("POST", "/me/password", {
        token: borrower.token,
        body: { current_password: m["wrong current password"], new_password: m["new password"] },
      }),
      400,
    );
    expectStatus(
      await call("POST", "/me/password", {
        token: borrower.token,
        body: { current_password: m["register password"], new_password: m["new password"] },
      }),
      204,
    );
    await befriend(borrower, lender);

    const providerBody = {
      kind: "openai_compatible",
      display_name: `sec log ${rand()}`,
      base_url: `${mock.url}/v1`,
      models: [M_OK, M_FAIL],
      visibility: "friends",
    };
    expectStatus(
      await call("POST", "/providers", {
        token: lender.token,
        body: { ...providerBody, base_url: "not a url", credential: m["rejected provider credential"] },
      }),
      400,
    );
    const provider = await call("POST", "/providers", { token: lender.token, body: { ...providerBody, credential: m.credential } });
    expectStatus(provider, 201);
    const providerId: string = provider.body.id;
    expectStatus(
      await call("PATCH", `/providers/${providerId}`, { token: lender.token, body: { credential: m["patched credential"] } }),
      200,
    );
    const share = await createShare(lender, providerId, { type: "user", id: borrower.id }, { models: [M_OK, M_FAIL] });
    const key = (await createApiKey(borrower)).secret;
    expect(key.startsWith("tsk_")).toBe(true);
    const okModel = `${share.id}/${M_OK}`;

    mock.setScenario(M_OK, { content: m.reply });
    const completion = await call("POST", "/v1/chat/completions", { token: key, body: chatBody(okModel, m.prompt) });
    expectStatus(completion, 200);
    expect(completion.body.choices[0].message.content).toBe(m.reply);

    mock.setScenario(M_OK, { content: m["stream reply"] });
    const streamed = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(chatBody(okModel, m["stream prompt"], true)),
      signal: AbortSignal.timeout(15_000),
    });
    expect(streamed.status).toBe(200);
    expect(await streamText(streamed)).toContain(m["stream reply"]);

    const unknownModel = `sec_unknown_${rand()}/${M_OK}`;
    expectNotFound(await call("POST", "/v1/chat/completions", { token: key, body: chatBody(unknownModel, m["unknown-model prompt"]) }));
    const truncated = JSON.stringify(chatBody(okModel, m["malformed-body prompt"])).slice(0, -3);
    expectStatus(
      await call("POST", "/v1/chat/completions", { token: key, rawBody: truncated, headers: { "content-type": "application/json" } }),
      400,
    );
    expectStatus(
      await call("POST", "/v1/chat/completions", {
        token: key,
        body: chatBody(`${share.id}/${M_FAIL}`, m["upstream-failure prompt"]),
        allow5xx: true,
      }),
      502,
    );

    const upstreamSaw = (prompt: string) =>
      mock.requests.find((r) => JSON.stringify(r.body).includes(prompt))?.headers.authorization ?? "";
    for (const prompt of [m.prompt, m["stream prompt"], m["upstream-failure prompt"]]) {
      expect(upstreamSaw(prompt)).toContain(m["patched credential"]);
    }

    await settledSize(SERVER_LOG!);
    const log = readFileSync(SERVER_LOG!);
    const thisRun = log.subarray(logStart).toString("utf8");
    for (const route of ["/api/auth/login", "/api/providers", "/v1/chat/completions"]) {
      expect(thisRun).toContain(route);
    }

    const haystack = log.toString("utf8").toLowerCase();
    const forbidden: Record<string, string> = {
      "lender session token": lender.token,
      "borrower session token": borrower.token,
      "proxy key secret": key,
      "proxy key secret after tsk_": key.slice("tsk_".length),
    };
    for (const [name, value] of Object.entries(m)) {
      const bytes = Buffer.from(value);
      forbidden[name] = value;
      forbidden[`${name} as base64`] = bytes.toString("base64").replace(/=+$/, "");
      forbidden[`${name} as hex`] = bytes.toString("hex");
    }
    const found = Object.entries(forbidden)
      .filter(([, value]) => haystack.includes(value.toLowerCase()))
      .map(([name]) => name);
    expect(found).toEqual([]);
  });
});
