import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  befriend,
  call,
  createApiKey,
  createGroup,
  createShare,
  errorOf,
  expectNotFound,
  expectStatus,
  inOneDay,
  listIds,
  listItems,
  rand,
  registerUser,
  syntheticCredential,
  wholeResponse,
  type User,
} from "./helpers";
import { type MockUpstream, sharedMockUpstream } from "../mocks/upstream";

// The mock is shared by every file in the run: models are unique here and traffic is counted per model.
const M_OK = `sec-proxy-ok-${rand()}`;
const M_DENIED = `sec-proxy-denied-${rand()}`; // offered by the provider, not by the share
const M_FAIL = `sec-proxy-fail-${rand()}`;

describe.skipIf(!BASE)("proxy authorization against the mock upstream", () => {
  let mock: MockUpstream;
  let setupError: string | undefined;
  let A: User, B: User, C: User;
  const credential = syntheticCredential();
  let providerId: string;
  let shareId: string;
  let keyB: string, keyC: string;
  let O: User, X: User, Y: User;
  let groupId: string, groupShareId: string;
  let keyX: string, keyY: string;

  function ready(): void {
    if (setupError) throw new Error(setupError);
  }

  const mockSaw = (model: string) =>
    mock.requests.filter((r) => (r.body as { model?: unknown } | null)?.model === model).length;

  const chat = (key: string, model: string) =>
    call("POST", "/v1/chat/completions", {
      token: key,
      body: { model, messages: [{ role: "user", content: "synthetic security test" }], max_tokens: 16 },
      allow5xx: true,
    });

  beforeAll(async () => {
    try {
      mock = await sharedMockUpstream();
    } catch (err) {
      setupError = `shared mock upstream unavailable: ${err}`;
      return;
    }
    mock.setScenario(M_FAIL, { status: 500 });
    [A, B, C] = [await registerUser(), await registerUser(), await registerUser()];
    await befriend(B, A);
    await befriend(C, A);
    const provider = await call("POST", "/providers", {
      token: A.token,
      body: {
        kind: "openai_compatible",
        display_name: `sec mock ${rand()}`,
        base_url: `${mock.url}/v1`,
        credential,
        models: [M_OK, M_DENIED, M_FAIL],
        visibility: "friends",
      },
    });
    if (provider.status !== 201) {
      setupError = `creating the mock-backed provider returned ${provider.status}: ${provider.text}`;
      return;
    }
    providerId = provider.body.id;
    const share = await call("POST", "/shares", {
      token: A.token,
      body: { provider_id: providerId, grantee: { type: "user", id: C.id }, approval_mode: "auto", ends_at: inOneDay(), models: [M_OK, M_FAIL] },
    });
    expectStatus(share, 201);
    shareId = share.body.id;
    keyB = (await createApiKey(B)).secret;
    keyC = (await createApiKey(C)).secret;
    [O, X, Y] = [await registerUser(), await registerUser(), await registerUser()];
    for (const user of [A, X, Y]) await befriend(O, user);
    groupId = await createGroup(O, [A, X, Y]);
    groupShareId = (await createShare(A, providerId, { type: "group", id: groupId }, { models: [M_OK] })).id;
    keyX = (await createApiKey(X)).secret;
    keyY = (await createApiKey(Y)).secret;
  });

  test("grantee C's request through the share reaches the mock (control)", async () => {
    ready();
    const before = mockSaw(M_OK);
    expectStatus(await chat(keyC, `${shareId}/${M_OK}`), 200);
    expect(mockSaw(M_OK)).toBe(before + 1);
  });

  test("a proxied response omits the provider credential", async () => {
    ready();
    const res = await chat(keyC, `${shareId}/${M_OK}`);
    expectStatus(res, 200);
    expect(wholeResponse(res)).not.toContain(credential);
  });

  test("a proxied upstream failure is 502 upstream_error and omits the provider credential", async () => {
    ready();
    const before = mockSaw(M_FAIL);
    const res = await chat(keyC, `${shareId}/${M_FAIL}`);
    expectStatus(res, 502);
    expect(errorOf(res).code).toBe("upstream_error");
    expect(res.headers.get("x-should-retry")).toBeNull();
    expect(mockSaw(M_FAIL)).toBe(before + 1);
    expect(wholeResponse(res)).not.toContain(credential);
  });

  test("a /v1 body without messages is 400 with x-should-retry false", async () => {
    ready();
    const res = await call("POST", "/v1/chat/completions", { token: keyC, body: { model: `${shareId}/${M_OK}` } });
    expectStatus(res, 400);
    expect(res.headers.get("x-should-retry")).toBe("false");
  });

  const intruderTargets: [string, () => string][] = [
    ["the share granted to C", () => `${shareId}/${M_OK}`],
    ["A's own provider id", () => `${providerId}/${M_OK}`],
    ["an unknown id", () => `sec_unknown_${rand()}/${M_OK}`],
  ];

  test.each(intruderTargets)("B's key on %s is 404 and the mock receives nothing", async (_label, model) => {
    ready();
    const before = mockSaw(M_OK);
    const res = await chat(keyB, model());
    expectNotFound(res);
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(mockSaw(M_OK)).toBe(before);
  });

  test("B's 404s on C's share and A's provider are indistinguishable from an unknown id", async () => {
    ready();
    const [onShare, onProvider, onUnknown] = await Promise.all(intruderTargets.map(([, model]) => chat(keyB, model())));
    const unknown = errorOf(onUnknown);
    expect({ ...errorOf(onShare), message: undefined }).toEqual({ ...unknown, message: undefined });
    expect({ ...errorOf(onProvider), message: undefined }).toEqual({ ...unknown, message: undefined });
  });

  test("grantee C asking for a model outside the share is 403 model_not_allowed and the mock receives nothing", async () => {
    ready();
    const res = await chat(keyC, `${shareId}/${M_DENIED}`);
    expectStatus(res, 403);
    expect(errorOf(res).code).toBe("model_not_allowed");
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(mockSaw(M_DENIED)).toBe(0);
  });

  test("B's /v1/models never lists the share granted to C", async () => {
    ready();
    const ofC = await call("GET", "/v1/models", { token: keyC });
    expectStatus(ofC, 200);
    expect(ofC.body.data.map((m: { id: string }) => m.id)).toContain(`${shareId}/${M_OK}`);
    const ofB = await call("GET", "/v1/models", { token: keyB });
    expectStatus(ofB, 200);
    expect(ofB.body.data.some((m: { id: string }) => m.id.startsWith(`${shareId}/`))).toBe(false);
  });

  test("B's /usage never contains the A-C usage event", async () => {
    ready();
    expectStatus(await chat(keyC, `${shareId}/${M_OK}`), 200);
    let eventId: string | undefined;
    for (let attempt = 0; attempt < 25 && !eventId; attempt++) {
      eventId = (await listItems(C, "/usage")).find((u) => u.share_id === shareId)?.id;
      if (!eventId) await Bun.sleep(200);
    }
    if (!eventId) throw new Error("control: C's /usage shows no event for the share within 5s");
    expect(await listIds(A, "/usage")).toContain(eventId);
    expect(await listIds(B, "/usage")).not.toContain(eventId);
  });

  test("group members X and Y reach the mock through A's group share (control)", async () => {
    ready();
    const before = mockSaw(M_OK);
    expectStatus(await chat(keyX, `${groupShareId}/${M_OK}`), 200);
    expectStatus(await chat(keyY, `${groupShareId}/${M_OK}`), 200);
    expect(mockSaw(M_OK)).toBe(before + 2);
  });

  test("plain member X cannot remove member Y (403 forbidden), and Y stays a member who still reaches the mock", async () => {
    ready();
    const members = async () => (await listItems(O, `/groups/${groupId}/members`)).map((m) => `${m.user.id}:${m.role}`).sort();
    const before = await members();
    const res = await call("DELETE", `/groups/${groupId}/members/${Y.id}`, { token: X.token });
    expectStatus(res, 403);
    expect(errorOf(res).code).toBe("forbidden");
    expect(await members()).toEqual(before);
    const calls = mockSaw(M_OK);
    expectStatus(await chat(keyY, `${groupShareId}/${M_OK}`), 200);
    expect(mockSaw(M_OK)).toBe(calls + 1);
  });

  const exMembers: [string, () => User, () => User, () => string][] = [
    ["removed by the owner", () => X, () => O, () => keyX],
    ["who left", () => Y, () => Y, () => keyY],
  ];
  test.each(exMembers)("a member %s is 404 on the group share and the mock receives nothing", async (_label, member, actor, key) => {
    ready();
    expectStatus(await call("DELETE", `/groups/${groupId}/members/${member().id}`, { token: actor().token }), 204);
    const before = mockSaw(M_OK);
    const res = await chat(key(), `${groupShareId}/${M_OK}`);
    expectNotFound(res);
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(mockSaw(M_OK)).toBe(before);
  });

  // Last in the file: it leaves the share paused.
  test("grantee C on a paused share is 403 share_paused and the mock receives nothing", async () => {
    ready();
    expectStatus(await call("POST", `/shares/${shareId}/pause`, { token: A.token }), 200);
    const before = mockSaw(M_OK);
    const res = await chat(keyC, `${shareId}/${M_OK}`);
    expectStatus(res, 403);
    expect(errorOf(res).code).toBe("share_paused");
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect(mockSaw(M_OK)).toBe(before);
  });
});
