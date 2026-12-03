import { beforeAll, describe, expect, test } from "bun:test";
import { type Json, type Schema, deref, operations, validate } from "../integration/contract/schema";
import { BASE, type HttpResult, TEST_TIMEOUT_MS, type User, befriend, call, mockUpstream, must, newUser, once, randomHex, url } from "./helpers";

type Values = { at: Json[]; over?: Json };
type Case = { key: string; values: Values; ok: number; send: (value: Json) => Promise<HttpResult>; echo?: (body: Json) => Json };

const UPPER = ["maxLength", "maxItems", "maximum", "pattern"];

// Keys read "<operationId> <in>:<field> <keyword>"; allOf/oneOf branches share their parent's key.
function requestBounds(): Map<string, Schema[]> {
  const found = new Map<string, Schema[]>();
  const walk = (node: Json, at: string): void => {
    const schema = deref(node);
    for (const kw of UPPER) if (schema[kw] !== undefined) found.set(`${at} ${kw}`, [...(found.get(`${at} ${kw}`) ?? []), schema]);
    for (const [name, sub] of Object.entries(schema.properties ?? {})) walk(sub, at.endsWith(":") ? `${at}${name}` : `${at}.${name}`);
    if (schema.items) walk(schema.items, `${at}[]`);
    for (const sub of [...(schema.allOf ?? []), ...(schema.oneOf ?? [])]) walk(sub, at);
  };
  for (const op of operations()) {
    for (const ref of op.spec.parameters ?? []) {
      const param = deref(ref);
      walk(param.schema, `${op.id} ${param.in}:${param.name}`);
    }
    const body = op.spec.requestBody && deref(op.spec.requestBody).content["application/json"]?.schema;
    if (body) walk(body, `${op.id} body:`);
  }
  return found;
}

const BOUNDS = requestBounds();

function nodes(key: string): Schema[] {
  const found = BOUNDS.get(key);
  if (!found) throw new Error(`"${key}" is not an upper bound in the contract`);
  return found;
}

function limit(key: string): number {
  const keyword = key.slice(key.lastIndexOf(" ") + 1);
  return nodes(key)[0][keyword];
}

// 2-, 3- and 4-byte UTF-8; the emoji is also a UTF-16 surrogate pair.
const WIDE = ["é", "中", "😀"];
const ascii = (n: number) => "a".repeat(n);
const wide = (n: number) => Array.from({ length: n }, (_, i) => WIDE[i % WIDE.length]).join("");
const hex = (n: number) => randomHex(Math.ceil(n / 2)).slice(0, n);

function text(key: string, asciiOnly = false): Values {
  const n = limit(key);
  return { at: asciiOnly ? [ascii(n)] : [ascii(n), wide(n)], over: ascii(n + 1) };
}

function randomText(key: string): Values {
  const n = limit(key);
  return { at: [hex(n)], over: hex(n + 1) };
}

function items(key: string, item: (i: number) => string): Values {
  const n = limit(key);
  const make = (count: number) => Array.from({ length: count }, (_, i) => item(i));
  return { at: [make(n)], over: make(n + 1) };
}

const MODEL = "bnd-model";
const HANDLE_KEYS = ["register body:handle pattern", "login body:handle pattern", "sendFriendRequest body:handle pattern"];
const HANDLE: Values = { at: [`b_${hex(30)}`], over: `b_${hex(31)}` };
const PASSWORD_KEYS = ["register body:password maxLength", "login body:password maxLength"];
const PASSWORD = text(PASSWORD_KEYS[0]);
const LAST_EVENT_ID: Values = { at: [hex(64)] };

const SKIPPED: [RegExp, string][] = [
  [/^(createSettlement|respondSettlement|listSettlements) /, "settlement bounds belong to the settlement suite"],
  [/ path:\w+ pattern$/, "out-of-range path ids are in tests/security/input-validation.test.ts; an in-range unknown id only reaches 404"],
  [/ (body|query):[\w.]*(_id|_ids\[\]|\.id) pattern$/, "must name an existing object, and the server picks its id length"],
  [/^(updateShare|createShareRequest|counterShareRequest) body:(terms\.)?usd_limit\.amount pattern$/, "the same PositiveMoney schema as createShare"],
];

const LISTS = operations().filter((op) => BOUNDS.has(`${op.id} query:limit maximum`) && !SKIPPED.some(([re]) => re.test(`${op.id} `)));

let A: User;
let B: User;

const post = (path: string, body: Json, user = A, headers?: Record<string, string>) => call("POST", path, { session: user.session, body, headers });
const patch = (path: string, body: Json) => call("PATCH", path, { session: A.session, body });
const idempotent = () => ({ "idempotency-key": crypto.randomUUID() });
const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const register = (fields: Json) =>
  call("POST", "/auth/register", {
    body: { handle: `b_${hex(20)}`, display_name: "bnd", password: `pw-${crypto.randomUUID()}`, session_mode: "bearer", ...fields },
  });
const login = (handle: string, password: string) => call("POST", "/auth/login", { body: { handle, password, session_mode: "bearer" } });
const providerBody = async (fields: Json) => ({
  kind: "openai_compatible",
  base_url: `${(await mockUpstream()).url}/v1`,
  display_name: `bnd ${hex(6)}`,
  credential: `bnd-cred-${crypto.randomUUID()}`,
  models: [MODEL],
  visibility: "friends",
  ...fields,
});
const sharedGroup = once(async (): Promise<string> => must(await post("/groups", { name: "bnd group" }), 201, "create group").id);
const sharedProvider = once(async (): Promise<string> => must(await post("/providers", await providerBody({})), 201, "create provider").id);
const shareBody = async (fields: Json) => ({
  provider_id: await sharedProvider(),
  grantee: { type: "user", id: B.id },
  approval_mode: "auto",
  ends_at: inOneHour(),
  models: [MODEL],
  ...fields,
});

// A fresh provider per request, so an open request never collides with the next one.
async function askFor(fields: Json, headers: Record<string, string>): Promise<HttpResult> {
  const provider = must(await post("/providers", await providerBody({})), 201, "create a provider to ask for");
  return post("/share-requests", { provider_id: provider.id, terms: { ends_at: inOneHour(), models: [MODEL] }, ...fields }, B, headers);
}

const modelId = (i: number) => `bnd-model-${String(i).padStart(3, "0")}`;
const modelIds = (body: Json) => body.models.map((m: Json) => m.id);

const CASES: Case[] = [
  {
    key: "register body:display_name maxLength",
    values: text("register body:display_name maxLength"),
    ok: 201,
    send: (v) => register({ display_name: v }),
    echo: (b) => b.user.display_name,
  },
  { key: "createApiKey body:name maxLength", values: text("createApiKey body:name maxLength"), ok: 201, send: (v) => post("/me/api-keys", { name: v }), echo: (b) => b.name },
  { key: "createGroup body:name maxLength", values: text("createGroup body:name maxLength"), ok: 201, send: (v) => post("/groups", { name: v }), echo: (b) => b.name },
  {
    key: "createGroup body:description maxLength",
    values: text("createGroup body:description maxLength"),
    ok: 201,
    send: (v) => post("/groups", { name: "bnd", description: v }),
    echo: (b) => b.description,
  },
  {
    key: "updateGroup body:name maxLength",
    values: text("updateGroup body:name maxLength"),
    ok: 200,
    send: async (v) => patch(`/groups/${await sharedGroup()}`, { name: v }),
    echo: (b) => b.name,
  },
  {
    key: "updateGroup body:description maxLength",
    values: text("updateGroup body:description maxLength"),
    ok: 200,
    send: async (v) => patch(`/groups/${await sharedGroup()}`, { name: "bnd", description: v }),
    echo: (b) => b.description,
  },
  {
    key: "createProvider body:display_name maxLength",
    values: text("createProvider body:display_name maxLength"),
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ display_name: v })),
    echo: (b) => b.display_name,
  },
  {
    key: "createProvider body:credential maxLength",
    values: text("createProvider body:credential maxLength", true),
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ credential: v })),
  },
  {
    key: "createProvider body:models maxItems",
    values: items("createProvider body:models maxItems", modelId),
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ models: v })),
    echo: modelIds,
  },
  {
    key: "updateProvider body:display_name maxLength",
    values: text("updateProvider body:display_name maxLength"),
    ok: 200,
    send: async (v) => patch(`/providers/${await sharedProvider()}`, { display_name: v }),
    echo: (b) => b.display_name,
  },
  {
    key: "updateProvider body:credential maxLength",
    values: text("updateProvider body:credential maxLength", true),
    ok: 200,
    send: async (v) => patch(`/providers/${await sharedProvider()}`, { credential: v }),
  },
  {
    key: "updateProvider body:models maxItems",
    values: items("updateProvider body:models maxItems", modelId),
    ok: 200,
    send: async (v) => patch(`/providers/${await sharedProvider()}`, { models: v }),
    echo: modelIds,
  },
  {
    key: "createShare header:Idempotency-Key maxLength",
    values: randomText("createShare header:Idempotency-Key maxLength"),
    ok: 201,
    send: async (v) => post("/shares", await shareBody({}), A, { "idempotency-key": v }),
  },
  {
    key: "createShare body:usd_limit.amount pattern",
    values: { at: ["999999999.999999999"] },
    ok: 201,
    send: async (v) => post("/shares", await shareBody({ usd_limit: { amount: v, currency: "USD" } }), A, idempotent()),
    echo: (b) => b.terms.usd_limit.amount,
  },
  {
    key: "createShareRequest header:Idempotency-Key maxLength",
    values: randomText("createShareRequest header:Idempotency-Key maxLength"),
    ok: 201,
    send: (v) => askFor({}, { "idempotency-key": v }),
  },
  {
    key: "createShareRequest body:message maxLength",
    values: text("createShareRequest body:message maxLength"),
    ok: 201,
    send: (v) => askFor({ message: v }, idempotent()),
    echo: (b) => b.message,
  },
  {
    key: "markNotificationsRead body:ids maxItems",
    values: items("markNotificationsRead body:ids maxItems", () => hex(64)),
    ok: 204,
    send: (v) => post("/notifications/read", { ids: v }),
  },
  {
    key: "markNotificationsRead body:ids[] pattern",
    values: { at: [hex(64)], over: hex(65) },
    ok: 204,
    send: (v) => post("/notifications/read", { ids: [v] }),
  },
];

const LIST_VALUES = new Map(
  LISTS.flatMap((op): [string, Values][] => [
    [`${op.id} query:limit maximum`, { at: [limit(`${op.id} query:limit maximum`)], over: limit(`${op.id} query:limit maximum`) + 1 }],
    [`${op.id} query:cursor maxLength`, { at: [], over: ascii(limit(`${op.id} query:cursor maxLength`) + 1) }],
  ]),
);

const VALUES = new Map<string, Values>([
  ...CASES.map((c): [string, Values] => [c.key, c.values]),
  ...HANDLE_KEYS.map((k): [string, Values] => [k, HANDLE]),
  ...PASSWORD_KEYS.map((k): [string, Values] => [k, PASSWORD]),
  ["streamEvents header:Last-Event-ID pattern", LAST_EVENT_ID],
  ...LIST_VALUES,
]);

function label(value: Json): string {
  if (Array.isArray(value)) return `${value.length} items`;
  if (typeof value !== "string") return JSON.stringify(value);
  return `${[...value].length} ${/^[\x20-\x7e]*$/.test(value) ? "ASCII" : "multi-byte"} code points`;
}

function lastReplaced(value: string): string {
  const points = [...value];
  points[points.length - 1] = points.at(-1) === "x" ? "y" : "x";
  return points.join("");
}

describe("contract bounds: the case table matches the contract", () => {
  test("every upper bound in a request schema is exercised here or skipped with a reason", () => {
    const untested = [...BOUNDS.keys()].filter((k) => !VALUES.has(k) && !SKIPPED.some(([re]) => re.test(k)));
    expect(untested).toEqual([]);
    expect([...VALUES.keys()].filter((k) => !BOUNDS.has(k))).toEqual([]);
  });

  test.each([...VALUES])("%s: values at the limit satisfy it and one past does not", (key, values) => {
    for (const value of values.at) {
      for (const schema of nodes(key)) expect(validate(schema, value)).toEqual([]);
    }
    if (values.over !== undefined) expect(nodes(key).some((schema) => validate(schema, values.over).length > 0)).toBe(true);
  });
});

describe.skipIf(!BASE)("contract bounds against the server", () => {
  beforeAll(async () => {
    [A, B] = await Promise.all([newUser(), newUser()]);
    await befriend(B, A);
  }, TEST_TIMEOUT_MS);

  for (const c of CASES) {
    for (const value of c.values.at) {
      test(
        `${c.key}: ${label(value)} at the limit is ${c.ok}${c.echo ? " and echoed unchanged" : ""}`,
        async () => {
          const body = must(await c.send(value), c.ok, c.key);
          if (c.echo) expect(c.echo(body)).toEqual(value);
        },
        TEST_TIMEOUT_MS,
      );
    }
    if (c.values.over !== undefined) {
      test(`${c.key}: ${label(c.values.over)}, one past the limit, is 400`, async () => {
        must(await c.send(c.values.over), 400, c.key);
      }, TEST_TIMEOUT_MS);
    }
  }

  test(`${HANDLE_KEYS.join(", ")}: a handle at the limit registers, logs in and is befriended, echoed unchanged`, async () => {
    const [handle] = HANDLE.at;
    const password = `pw-${crypto.randomUUID()}`;
    expect(must(await register({ handle, password }), 201, "register").user.handle).toBe(handle);
    expect(must(await login(handle, password), 200, "login").user.handle).toBe(handle);
    expect(must(await post("/friend-requests", { handle }), 201, "send friend request").to.handle).toBe(handle);
  }, TEST_TIMEOUT_MS);

  test(`${HANDLE_KEYS.join(", ")}: a handle one past the limit is 400`, async () => {
    must(await register({ handle: HANDLE.over }), 400, "register");
    must(await login(HANDLE.over, "pw-not-checked"), 400, "login");
    must(await post("/friend-requests", { handle: HANDLE.over }), 400, "send friend request");
  }, TEST_TIMEOUT_MS);

  for (const password of PASSWORD.at) {
    test(`${PASSWORD_KEYS.join(", ")}: ${label(password)} registers and logs in; changing only the last code point is 401`, async () => {
      const handle = `b_${hex(20)}`;
      must(await register({ handle, password }), 201, "register");
      must(await login(handle, password), 200, "login with the password");
      must(await login(handle, lastReplaced(password)), 401, "login with only the last code point changed");
    }, TEST_TIMEOUT_MS);
  }

  test(`${PASSWORD_KEYS.join(", ")}: ${label(PASSWORD.over)}, one past the limit, is 400`, async () => {
    must(await register({ password: PASSWORD.over }), 400, "register");
    must(await login(A.handle, PASSWORD.over), 400, "login");
  }, TEST_TIMEOUT_MS);

  test("streamEvents header:Last-Event-ID pattern: an id at the limit opens the stream", async () => {
    const abort = new AbortController();
    try {
      const res = await fetch(url("/events"), {
        headers: { authorization: `Bearer ${A.session.bearer}`, accept: "text/event-stream", "last-event-id": LAST_EVENT_ID.at[0] },
        signal: abort.signal,
      });
      if (res.status !== 200) throw new Error(`GET /events: expected HTTP 200, got ${res.status}: ${(await res.text()).slice(0, 500)}`);
      expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    } finally {
      abort.abort();
    }
  }, TEST_TIMEOUT_MS);

  const listPath = async (path: string) => (path.includes("{groupId}") ? path.replace("{groupId}", await sharedGroup()) : path);

  for (const op of LISTS) {
    const { at, over } = LIST_VALUES.get(`${op.id} query:limit maximum`)!;
    test(`${op.id} query:limit maximum: limit=${at[0]} is 200 and limit=${over} is 400`, async () => {
      must(await call("GET", `${await listPath(op.path)}?limit=${at[0]}`, { session: A.session }), 200, `limit=${at[0]}`);
      must(await call("GET", `${await listPath(op.path)}?limit=${over}`, { session: A.session }), 400, `limit=${over}`);
    }, TEST_TIMEOUT_MS);
    const cursor = LIST_VALUES.get(`${op.id} query:cursor maxLength`)!.over;
    test(`${op.id} query:cursor maxLength: a cursor of ${label(cursor)}, one past the limit, is 400`, async () => {
      must(await call("GET", `${await listPath(op.path)}?cursor=${cursor}`, { session: A.session }), 400, "long cursor");
    }, TEST_TIMEOUT_MS);
  }

  test("listApiKeys query:limit maximum: a full page is exactly the limit and the next page holds the rest", async () => {
    const pageSize = limit("listApiKeys query:limit maximum");
    const owner = await newUser();
    for (let made = 1; made <= pageSize; made += 20) {
      const batch = Array.from({ length: Math.min(20, pageSize + 1 - made) }, (_, i) => post("/me/api-keys", { name: `bnd ${made + i}` }, owner));
      for (const res of await Promise.all(batch)) must(res, 201, "create api key");
    }
    const first = must(await call("GET", `/me/api-keys?limit=${pageSize}`, { session: owner.session }), 200, "first page");
    expect(first.items).toHaveLength(pageSize);
    expect(first.next_cursor).toBeString();
    const second = must(
      await call("GET", `/me/api-keys?limit=${pageSize}&cursor=${encodeURIComponent(first.next_cursor)}`, { session: owner.session }),
      200,
      "second page",
    );
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor ?? null).toBeNull();
    expect(new Set([...first.items, ...second.items].map((k: Json) => k.id)).size).toBe(pageSize + 1);
  }, TEST_TIMEOUT_MS);
});
