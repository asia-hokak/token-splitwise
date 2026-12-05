import { beforeAll, describe, expect, test } from "bun:test";
import { type Json, type Schema, deref, operations, validate } from "../integration/contract/schema";
import { BASE, type HttpResult, TEST_TIMEOUT_MS, type User, befriend, call, expectFinal, expectRejected, lend, mockUpstream, must, newUser, once, randomHex, url } from "./helpers";

type Values = { at: Json[]; beyond?: Json };
type Case = {
  key: string;
  values?: Values;
  // Builds the values from the bound, so the case can be mirrored onto the matching lower bound.
  make?: (key: string) => Values;
  ok: number;
  send: (value: Json) => Promise<HttpResult>;
  echo?: (body: Json) => Json;
  // Maps the contract-checked value to the one sent, for values that depend on the running server.
  prepare?: (value: Json) => Promise<Json>;
  field?: string;
};

const UPPER = ["maxLength", "maxItems", "maximum", "pattern"];
const LOWER = ["minLength", "minItems", "minimum", "exclusiveMinimum"];

// Keys read "<operationId> <in>:<field> <keyword>"; allOf/oneOf branches share their parent's key.
function requestBounds(): Map<string, Schema[]> {
  const found = new Map<string, Schema[]>();
  const walk = (node: Json, at: string): void => {
    const schema = deref(node);
    for (const kw of [...UPPER, ...LOWER]) if (schema[kw] !== undefined) found.set(`${at} ${kw}`, [...(found.get(`${at} ${kw}`) ?? []), schema]);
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
  if (!found) throw new Error(`"${key}" is not a bound in the contract`);
  return found;
}

function limit(key: string): number {
  const keyword = key.slice(key.lastIndexOf(" ") + 1);
  return nodes(key)[0][keyword];
}

const isLower = (key: string) => LOWER.includes(key.slice(key.lastIndexOf(" ") + 1));
const beyond = (key: string) => limit(key) + (isLower(key) ? -1 : 1);
const LOWER_OF: Record<string, string> = { maxLength: "minLength", maxItems: "minItems", maximum: "minimum" };
const lowerOf = (key: string) => key.replace(/ (maxLength|maxItems|maximum)$/, (_, kw: string) => ` ${LOWER_OF[kw]}`);

// 2-, 3- and 4-byte UTF-8; the emoji is also a UTF-16 surrogate pair.
const WIDE = ["é", "中", "😀"];
const ascii = (n: number) => "a".repeat(n);
const wide = (n: number) => Array.from({ length: n }, (_, i) => WIDE[i % WIDE.length]).join("");
const hex = (n: number) => randomHex(Math.ceil(n / 2)).slice(0, n);

// Multi-byte text is what over-counting (bytes, UTF-16 units) wrongly rejects at a maximum
// and wrongly accepts below a minimum.
function text(key: string, asciiOnly = false): Values {
  const n = limit(key);
  if (isLower(key)) return { at: [ascii(n)], beyond: asciiOnly ? ascii(n - 1) : wide(n - 1) };
  return { at: asciiOnly ? [ascii(n)] : [ascii(n), wide(n)], beyond: ascii(n + 1) };
}

// A reused key with a different body is a 409, so every send gets a new key of the same length.
const freshKey = async (sample: string) => hex(sample.length);

function randomText(key: string): Values {
  return { at: [hex(limit(key))], beyond: hex(beyond(key)) };
}

function number(key: string): Values {
  return { at: [limit(key)], beyond: beyond(key) };
}

function items(key: string, item: (i: number) => string): Values {
  const make = (count: number) => Array.from({ length: count }, (_, i) => item(i));
  return { at: [make(limit(key))], beyond: make(beyond(key)) };
}

const MODEL = "bnd-model";
const HANDLE_KEYS = ["register body:handle pattern", "login body:handle pattern", "sendFriendRequest body:handle pattern"];
const HANDLE: Values = { at: [`b_${hex(30)}`], beyond: `b_${hex(31)}` };
const PASSWORD_KEYS = ["register body:password maxLength", "login body:password maxLength"];
const PASSWORD = text(PASSWORD_KEYS[0]);
const LAST_EVENT_ID: Values = { at: [hex(64)] };

const SKIPPED: [RegExp, string][] = [
  [/ path:\w+ pattern$/, "out-of-range path ids are in tests/security/input-validation.test.ts; an in-range unknown id only reaches 404"],
  [/ (body|query):[\w.]*(_id|_ids\[\]|\.id) pattern$/, "must name an existing object, and the server picks its id length"],
  [/^(updateShare|createShareRequest|counterShareRequest) body:(terms\.)?usd_limit\.amount pattern$/, "the same PositiveMoney schema as createShare"],
  [/^createSettlement body:amount\.amount pattern$/, "the same PositiveMoney schema as createShare; tests/e2e/settlements.test.ts sends the largest amount"],
  [
    /^changePassword body:current_password minLength$/,
    "no account has a password shorter than register's minLength, and a wrong current_password is the same 400 as an empty one",
  ],
];

const LISTS = operations().filter((op) => BOUNDS.has(`${op.id} query:limit maximum`) && !SKIPPED.some(([re]) => re.test(`${op.id} `)));

let A: User;
let B: User;
// Share requests are rate-limited per user (429), so the requests of one run are spread over these.
let requesters: User[] = [];
let requestsSent = 0;
const requester = () => requesters[requestsSent++ % requesters.length];

const post = (path: string, body: Json, user = A, headers?: Record<string, string>) => call("POST", path, { session: user.session, body, headers });
const patch = (path: string, body: Json) => call("PATCH", path, { session: A.session, body });
const idempotent = () => ({ "idempotency-key": crypto.randomUUID() });
const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const register = (fields: Json) =>
  call("POST", "/auth/register", {
    body: { handle: `b_${hex(20)}`, display_name: "bnd", password: `pw-${crypto.randomUUID()}`, session_mode: "bearer", ...fields },
  });
const login = (handle: string, password: string) => call("POST", "/auth/login", { body: { handle, password, session_mode: "bearer" } });
// A fresh account per send: a successful change replaces the password the next send would need.
const changePassword = async (password: string, body: Json) =>
  call("POST", "/me/password", { session: { bearer: must(await register({ password }), 201, "register").token }, body });
const currentPasswordKey = "changePassword body:current_password maxLength";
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
const patchedProvider = once(async (): Promise<string> => must(await post("/providers", await providerBody({})), 201, "create provider").id);
const shareBody = async (fields: Json) => ({
  provider_id: (await providerOffering([MODEL])).id,
  grantee: { type: "user", id: B.id },
  approval_mode: "auto",
  ends_at: inOneHour(),
  models: [MODEL],
  ...fields,
});

const settle = (fields: Json, headers = idempotent()) =>
  post("/settlements", { to_user_id: B.id, amount: { amount: "0.01", currency: "USD" }, ...fields }, A, headers);

async function askFor(fields: Json, headers: Record<string, string>): Promise<HttpResult> {
  const provider = await providerOffering([MODEL]);
  return closed(await post("/share-requests", { provider_id: provider.id, terms: { ends_at: inOneHour(), models: [MODEL] }, ...fields }, requester(), headers));
}

const modelId = (i: number) => `bnd-model-${String(i).padStart(3, "0")}`;
const modelIds = (body: Json) => body.models.map((m: Json) => m.id);

async function createMany(count: number, create: (i: number) => Promise<HttpResult>, what: string): Promise<Json[]> {
  const created: Json[] = [];
  for (let i = 0; i < count; i += 20) {
    const batch = await Promise.all(Array.from({ length: Math.min(20, count - i) }, (_, j) => create(i + j)));
    created.push(...batch.map((res) => must(res, 201, what)));
  }
  return created;
}

const PLACEHOLDER_ORIGIN = "http://127.0.0.1:65535";
const urlOfLength = (origin: string, n: number) => `${origin}/v1/${ascii(n - origin.length - 4)}`;
const baseUrlKey = "createProvider body:base_url maxLength";
const groupIdsKey = "createProvider body:visible_group_ids maxItems";

const manyGroups = once(async (): Promise<string[]> => {
  const groups = await createMany(limit(groupIdsKey) + 1, (i) => post("/groups", { name: `bnd ${i}` }), "create group");
  return groups.map((g) => g.id).sort();
});
const groupValues = (key: string): Values => items(key, (i) => `g${i}`);
const realGroups = async (ids: string[]) => (await manyGroups()).slice(0, ids.length);
const sortedGroups = (body: Json) => [...body.visible_group_ids].sort();

const terms = (fields: Json) => ({ ends_at: inOneHour(), models: [MODEL], ...fields });

// Provider creation is rate-limited per user, so A reuses one provider per offering and B sends the createProvider
// cases. A requester may hold only one open request per provider, so every share request is declined once sent.
const offerings = new Map<string, Promise<string>>();
const createOffering = async (models: string[]) =>
  must(await post("/providers", await providerBody({ models })), 201, "create a provider offering the models").id;
const decline = async (request: Json, by: User) =>
  must(await call("POST", `/share-requests/${request.id}/decline`, { session: by.session }), 200, "decline the request");
async function closed(res: HttpResult): Promise<HttpResult> {
  if (res.status === 201) await decline(res.body, A);
  return res;
}

// A model outside the provider's own bounds can't be offered, so those one-beyond 400s are unattributable.
async function providerOffering(models: string[]): Promise<{ id: string; models: string[] }> {
  const fits = (m: string) => [...m].length >= limit("createProvider body:models[] minLength") && [...m].length <= limit("createProvider body:models[] maxLength");
  const usable = [...new Set(models)].filter(fits);
  const offered = usable.length ? usable.slice(0, limit("createProvider body:models maxItems")) : [MODEL];
  const key = JSON.stringify(offered);
  if (!offerings.has(key)) offerings.set(key, createOffering(offered));
  return { id: await offerings.get(key)!, models: offered };
}

async function shareOffering(models: string[]): Promise<Json> {
  const provider = await providerOffering(models);
  const body = { provider_id: provider.id, grantee: { type: "user", id: B.id }, approval_mode: "auto", ...terms({ models: [provider.models[0]] }) };
  return must(await post("/shares", body, A, idempotent()), 201, "create a share");
}

type TermsOp = { id: string; at: string; ok: number; send: (fields: Json) => Promise<HttpResult>; terms: (body: Json) => Json };

const TERMS_OPS: TermsOp[] = [
  {
    id: "createShare",
    at: "",
    ok: 201,
    terms: (b) => b.terms,
    send: async (fields) => {
      const t = terms(fields);
      const provider = await providerOffering(t.models);
      return post("/shares", { provider_id: provider.id, grantee: { type: "user", id: B.id }, approval_mode: "auto", ...t }, A, idempotent());
    },
  },
  {
    id: "updateShare",
    at: "",
    ok: 200,
    terms: (b) => b.terms,
    send: async (fields) => patch(`/shares/${(await shareOffering(fields.models ?? [MODEL])).id}`, fields),
  },
  {
    id: "createShareRequest",
    at: "terms.",
    ok: 201,
    terms: (b) => b.terms,
    send: async (fields) => {
      const t = terms(fields);
      return closed(await post("/share-requests", { provider_id: (await providerOffering(t.models)).id, terms: t }, requester(), idempotent()));
    },
  },
  {
    id: "counterShareRequest",
    at: "",
    ok: 200,
    terms: (b) => b.counter_terms,
    send: async (fields) => {
      const t = terms(fields);
      const provider = await providerOffering(t.models);
      const asker = requester();
      const asked = must(
        await post("/share-requests", { provider_id: provider.id, terms: terms({ models: [provider.models[0]] }) }, asker, idempotent()),
        201,
        "ask for a share to counter",
      );
      const countered = await post(`/share-requests/${asked.id}/counter`, t, A);
      await decline(asked, countered.status === 200 ? asker : A);
      return countered;
    },
  },
];

const TERMS_CASES: Case[] = TERMS_OPS.flatMap((op) => {
  const key = (field: string, keyword: string) => `${op.id} body:${op.at}${field} ${keyword}`;
  return [
    {
      key: key("request_limit", "maximum"),
      make: number,
      ok: op.ok,
      send: (v) => op.send({ request_limit: v }),
      echo: (b) => op.terms(b).request_limit,
    },
    {
      key: key("max_output_tokens", "maximum"),
      make: number,
      ok: op.ok,
      send: (v) => op.send({ max_output_tokens: v }),
      echo: (b) => op.terms(b).max_output_tokens,
    },
    {
      key: key("models", "maxItems"),
      make: (k) => items(k, modelId),
      ok: op.ok,
      send: (v) => op.send({ models: v }),
      echo: (b) => [...op.terms(b).models].sort(),
    },
    {
      key: key("models[]", "maxLength"),
      make: text,
      ok: op.ok,
      send: (v) => op.send({ models: [v] }),
      echo: (b) => op.terms(b).models[0],
    },
  ];
});

const lent = once(() => lend({ lender: A, borrower: B }, [MODEL], { models: [MODEL] }));
const chatWith = (fields: Json) => call("POST", "/v1/chat/completions", { key: B.key, body: { messages: [{ role: "user", content: "bnd" }], ...fields } });
const modelRefKey = "proxyChatCompletions body:model maxLength";
const refOfLength = (n: number, name: (n: number) => string) => `${hex(64)}/${name(n - 65)}`;
const borrowedModel = async () => `${(await lent()).share.id}/${MODEL}`;
const messagesKey = "proxyChatCompletions body:messages maxItems";
const userMessages = (n: number) => Array.from({ length: n }, () => ({ role: "user", content: "m" }));
const MESSAGES: Values = { at: [userMessages(limit(messagesKey))], beyond: userMessages(beyond(messagesKey)) };
// Stated only in the messages description, so no schema keyword carries it.
const CONTENT_PARTS_LIMIT = 1000;
const partsMessage = (n: number) => [{ role: "user", content: Array.from({ length: n }, () => ({ type: "text", text: "p" })) }];
const CONTENT_PARTS_TOTAL_LIMIT = 20000;
const fullMessages = (total: number) =>
  Array.from({ length: Math.ceil(total / CONTENT_PARTS_LIMIT) }, (_, i) => Math.min(CONTENT_PARTS_LIMIT, total - i * CONTENT_PARTS_LIMIT)).flatMap(partsMessage);

// A well-formed `<id>/<model>` that names nothing is a 404, which comes after the body is checked, so
// a 400 can only come from the bound. A Responses-wire model exists only on a subscription kind.
const nowhere = `${hex(64)}/${MODEL}`;
const responsesWith = (fields: Json) => call("POST", "/v1/responses", { key: B.key, body: { model: nowhere, input: "bnd", ...fields } });
const inputKey = "proxyResponses body:input maxItems";
const inputItems = (n: number) => Array.from({ length: n }, () => ({ role: "user", content: "m" }));

const UPPER_CASES: Case[] = [
  {
    key: "register body:display_name maxLength",
    make: text,
    ok: 201,
    send: (v) => register({ display_name: v }),
    echo: (b) => b.user.display_name,
  },
  {
    key: "changePassword body:new_password maxLength",
    make: text,
    ok: 204,
    send: (v) => {
      const password = `pw-${crypto.randomUUID()}`;
      return changePassword(password, { current_password: password, new_password: v });
    },
  },
  // A wrong current_password is also 400, so only the limit itself is attributable.
  {
    key: currentPasswordKey,
    values: { at: text(currentPasswordKey).at },
    ok: 204,
    send: (v) => changePassword(v, { current_password: v, new_password: `pw-${crypto.randomUUID()}` }),
  },
  { key: "createApiKey body:name maxLength", make: text, ok: 201, send: (v) => post("/me/api-keys", { name: v }), echo: (b) => b.name },
  { key: "createGroup body:name maxLength", make: text, ok: 201, send: (v) => post("/groups", { name: v }), echo: (b) => b.name },
  {
    key: "createGroup body:description maxLength",
    make: text,
    ok: 201,
    send: (v) => post("/groups", { name: "bnd", description: v }),
    echo: (b) => b.description,
  },
  {
    key: "updateGroup body:name maxLength",
    make: text,
    ok: 200,
    send: async (v) => patch(`/groups/${await sharedGroup()}`, { name: v }),
    echo: (b) => b.name,
  },
  {
    key: "updateGroup body:description maxLength",
    make: text,
    ok: 200,
    send: async (v) => patch(`/groups/${await sharedGroup()}`, { name: "bnd", description: v }),
    echo: (b) => b.description,
  },
  {
    key: "createProvider body:display_name maxLength",
    make: text,
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ display_name: v }), B),
    echo: (b) => b.display_name,
  },
  {
    key: "createProvider body:credential maxLength",
    make: (k) => text(k, true),
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ credential: v }), B),
  },
  {
    key: "createProvider body:models maxItems",
    make: (k) => items(k, modelId),
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ models: v }), B),
    echo: modelIds,
  },
  {
    key: "updateProvider body:display_name maxLength",
    make: text,
    ok: 200,
    send: async (v) => patch(`/providers/${await patchedProvider()}`, { display_name: v }),
    echo: (b) => b.display_name,
  },
  {
    key: "updateProvider body:credential maxLength",
    make: (k) => text(k, true),
    ok: 200,
    send: async (v) => patch(`/providers/${await patchedProvider()}`, { credential: v }),
  },
  {
    key: "updateProvider body:models maxItems",
    make: (k) => items(k, modelId),
    ok: 200,
    send: async (v) => patch(`/providers/${await patchedProvider()}`, { models: v }),
    echo: modelIds,
  },
  {
    key: "createShare header:Idempotency-Key maxLength",
    make: randomText,
    ok: 201,
    prepare: freshKey,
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
    make: randomText,
    ok: 201,
    prepare: freshKey,
    send: (v) => askFor({}, { "idempotency-key": v }),
  },
  {
    key: "createShareRequest body:message maxLength",
    make: text,
    ok: 201,
    send: (v) => askFor({ message: v }, idempotent()),
    echo: (b) => b.message,
  },
  {
    key: "createSettlement header:Idempotency-Key maxLength",
    make: randomText,
    ok: 201,
    prepare: freshKey,
    field: "Idempotency-Key",
    send: (v) => settle({}, { "idempotency-key": v }),
  },
  { key: "createSettlement body:note maxLength", make: text, ok: 201, field: "note", send: (v) => settle({ note: v }), echo: (b) => b.note },
  {
    key: "markNotificationsRead body:ids maxItems",
    make: (k) => items(k, () => hex(64)),
    ok: 204,
    send: (v) => post("/notifications/read", { ids: v }),
  },
  {
    key: "markNotificationsRead body:ids[] pattern",
    values: { at: [hex(64)], beyond: hex(65) },
    ok: 204,
    send: (v) => post("/notifications/read", { ids: [v] }),
  },
  {
    key: "putPreferences body:theme pattern",
    values: { at: [`${hex(31)}-`], beyond: hex(33) },
    ok: 200,
    field: "theme",
    send: (v) => call("PUT", "/me/preferences", { session: A.session, body: { theme: v, mode: null } }),
    echo: (b) => b.theme,
  },
  {
    key: baseUrlKey,
    values: { at: [urlOfLength(PLACEHOLDER_ORIGIN, limit(baseUrlKey))], beyond: urlOfLength(PLACEHOLDER_ORIGIN, limit(baseUrlKey) + 1) },
    ok: 201,
    prepare: async (v) => urlOfLength((await mockUpstream()).url, v.length),
    send: async (v) => post("/providers", await providerBody({ base_url: v }), B),
    echo: (b) => b.base_url,
  },
  {
    key: "createProvider body:models[] maxLength",
    make: text,
    ok: 201,
    send: async (v) => post("/providers", await providerBody({ models: [v] }), B),
    echo: (b) => modelIds(b)[0],
  },
  {
    key: "updateProvider body:models[] maxLength",
    make: text,
    ok: 200,
    send: async (v) => patch(`/providers/${await patchedProvider()}`, { models: [v] }),
    echo: (b) => modelIds(b)[0],
  },
  {
    key: groupIdsKey,
    make: groupValues,
    ok: 201,
    prepare: realGroups,
    send: async (v) => post("/providers", await providerBody({ visibility: "groups", visible_group_ids: v })),
    echo: sortedGroups,
  },
  {
    key: "updateProvider body:visible_group_ids maxItems",
    make: groupValues,
    ok: 200,
    prepare: realGroups,
    send: async (v) => patch(`/providers/${await patchedProvider()}`, { visibility: "groups", visible_group_ids: v }),
    echo: sortedGroups,
  },
  {
    key: "proxyChatCompletions body:max_tokens maximum",
    make: number,
    ok: 200,
    send: async (v) => chatWith({ model: `${(await lent()).share.id}/${MODEL}`, max_tokens: v }),
  },
  // A well-formed `<id>/<model>` that names nothing is a 404 by contract, so a 400 can only come from the length.
  {
    key: modelRefKey,
    values: { at: [refOfLength(limit(modelRefKey), ascii), refOfLength(limit(modelRefKey), wide)], beyond: refOfLength(limit(modelRefKey) + 1, ascii) },
    ok: 404,
    send: (v) => chatWith({ model: v }),
  },
  {
    key: "proxyResponses body:model maxLength",
    values: {
      at: [refOfLength(limit("proxyResponses body:model maxLength"), ascii), refOfLength(limit("proxyResponses body:model maxLength"), wide)],
      beyond: refOfLength(limit("proxyResponses body:model maxLength") + 1, ascii),
    },
    ok: 404,
    send: (v) => responsesWith({ model: v }),
    field: "model",
  },
  { key: "proxyResponses body:max_output_tokens maximum", make: number, ok: 404, send: (v) => responsesWith({ max_output_tokens: v }), field: "max_output_tokens" },
  {
    key: inputKey,
    values: { at: [inputItems(limit(inputKey))], beyond: inputItems(beyond(inputKey)) },
    ok: 404,
    send: (v) => responsesWith({ input: v }),
    field: "input",
  },
  ...TERMS_CASES,
];

const LOWER_ONLY_CASES: Case[] = [
  { key: "register body:password minLength", make: text, ok: 201, send: (v) => register({ password: v }) },
  // A well-formed wrong password is 401 by contract, so a 400 can only come from the length.
  { key: "login body:password minLength", make: text, ok: 401, send: (v) => login(A.handle, v) },
  { key: "proxyChatCompletions body:model minLength", make: text, ok: 404, send: (v) => chatWith({ model: v }) },
  { key: "proxyResponses body:model minLength", make: text, ok: 404, send: (v) => responsesWith({ model: v }), field: "model" },
  { key: "proxyResponses body:input minLength", make: text, ok: 404, send: (v) => responsesWith({ input: v }), field: "input" },
];

const BLANK_FIELDS: [string, (v: string) => Promise<HttpResult>][] = [
  ["register body:display_name", (v) => register({ display_name: v })],
  ["createApiKey body:name", (v) => post("/me/api-keys", { name: v })],
  ["createGroup body:name", (v) => post("/groups", { name: v })],
  ["updateGroup body:name", async (v) => patch(`/groups/${await sharedGroup()}`, { name: v })],
  ["createProvider body:display_name", async (v) => post("/providers", await providerBody({ display_name: v }), B)],
  ["updateProvider body:display_name", async (v) => patch(`/providers/${await patchedProvider()}`, { display_name: v })],
  ["createProvider body:models[]", async (v) => post("/providers", await providerBody({ models: [v] }), B)],
  ["updateProvider body:models[]", async (v) => patch(`/providers/${await patchedProvider()}`, { models: [v] })],
];
const BLANKS = ["   ", "\t\n"];
const GROUP_DESCRIPTIONS: [string, number, (v: string) => Promise<HttpResult>][] = [
  ["createGroup body:description", 201, (v) => post("/groups", { name: "bnd", description: v })],
  ["updateGroup body:description", 200, async (v) => patch(`/groups/${await sharedGroup()}`, { name: "bnd", description: v })],
];

const CASES = [
  ...UPPER_CASES,
  ...UPPER_CASES.filter((c) => c.make && lowerOf(c.key) !== c.key && BOUNDS.has(lowerOf(c.key))).map((c) => ({ ...c, key: lowerOf(c.key) })),
  ...LOWER_ONLY_CASES,
].map((c) => ({ ...c, values: c.values ?? c.make!(c.key) }));

const LIST_VALUES = new Map(
  LISTS.flatMap((op): [string, Values][] => [
    [`${op.id} query:limit maximum`, number(`${op.id} query:limit maximum`)],
    [`${op.id} query:limit minimum`, number(`${op.id} query:limit minimum`)],
    [`${op.id} query:cursor maxLength`, { at: [], beyond: ascii(limit(`${op.id} query:cursor maxLength`) + 1) }],
  ]),
);

const VALUES = new Map<string, Values>([
  ...CASES.map((c): [string, Values] => [c.key, c.values]),
  ...HANDLE_KEYS.map((k): [string, Values] => [k, HANDLE]),
  ...PASSWORD_KEYS.map((k): [string, Values] => [k, PASSWORD]),
  ["streamEvents header:Last-Event-ID pattern", LAST_EVENT_ID],
  [messagesKey, MESSAGES],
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
  test("every bound in a request schema is exercised here or skipped with a reason", () => {
    const untested = [...BOUNDS.keys()].filter((k) => !VALUES.has(k) && !SKIPPED.some(([re]) => re.test(k)));
    expect(untested).toEqual([]);
    expect([...VALUES.keys()].filter((k) => !BOUNDS.has(k))).toEqual([]);
    expect(SKIPPED.filter(([re]) => ![...BOUNDS.keys()].some((k) => re.test(k))).map(([re]) => String(re))).toEqual([]);
  });

  test.each([...VALUES])("%s: values at the limit satisfy it and one beyond does not", (key, values) => {
    for (const value of values.at) {
      for (const schema of nodes(key)) expect(validate(schema, value)).toEqual([]);
    }
    if (values.beyond !== undefined) expect(nodes(key).some((schema) => validate(schema, values.beyond).length > 0)).toBe(true);
  });
});

describe.skipIf(!BASE)("contract bounds against the server", () => {
  beforeAll(async () => {
    A = await newUser();
    for (let i = 0; i < 4; i++) requesters.push(await newUser());
    B = requesters[0];
    for (const user of requesters) await befriend(user, A);
  }, TEST_TIMEOUT_MS);

  for (const c of CASES) {
    for (const value of c.values.at) {
      test(
        `${c.key}: ${label(value)} at the limit is ${c.ok}${c.echo ? " and echoed unchanged" : ""}`,
        async () => {
          const sent = c.prepare ? await c.prepare(value) : value;
          const body = must(await c.send(sent), c.ok, c.key);
          if (c.ok === 404) expect(body.error?.code).toBe("not_found");
          if (c.echo) expect(c.echo(body)).toEqual(sent);
        },
        TEST_TIMEOUT_MS,
      );
    }
    if (c.values.beyond !== undefined) {
      test(`${c.key}: ${label(c.values.beyond)}, one ${isLower(c.key) ? "below" : "past"} the limit, is 400 while the limit itself is ${c.ok}`, async () => {
        const prepare = c.prepare ?? (async (v: Json) => v);
        const control = must(await c.send(await prepare(c.values.at[0])), c.ok, `${c.key} at the limit (control)`);
        if (c.ok === 404) expect(control.error?.code).toBe("not_found");
        const rejected = must(await c.send(await prepare(c.values.beyond)), 400, c.key);
        if (c.field) expect(rejected.error).toMatchObject({ code: "validation_failed", fields: { [c.field]: expect.any(String) } });
      }, TEST_TIMEOUT_MS);
    }
  }

  for (const [key, send] of BLANK_FIELDS) {
    for (const blank of BLANKS) {
      test(`${key}: ${JSON.stringify(blank)} is 400 validation_failed ("Must not be blank.")`, async () => {
        expectRejected(await send(blank), 400, "validation_failed");
      }, TEST_TIMEOUT_MS);
    }
  }

  for (const [key, ok, send] of GROUP_DESCRIPTIONS) {
    test(`${key}: "" is ${ok} ("May be empty, but not only whitespace.")`, async () => {
      must(await send(""), ok, key);
    }, TEST_TIMEOUT_MS);
    for (const blank of BLANKS) {
      test(`${key}: ${JSON.stringify(blank)} is 400 validation_failed on description ("May be empty, but not only whitespace.")`, async () => {
        const res = await send(blank);
        expectRejected(res, 400, "validation_failed");
        expect(res.body.error.fields?.description).toBeString();
      }, TEST_TIMEOUT_MS);
    }
  }

  test("updateGroup body:description: a rejected blank leaves the description unchanged", async () => {
    const id = await sharedGroup();
    const kept = `bnd ${hex(6)}`;
    must(await patch(`/groups/${id}`, { name: "bnd", description: kept }), 200, "set the description");
    for (const blank of BLANKS) expectRejected(await patch(`/groups/${id}`, { name: "bnd", description: blank }), 400, "validation_failed");
    expect(must(await call("GET", `/groups/${id}`, { session: A.session }), 200, "get group").description).toBe(kept);
  }, TEST_TIMEOUT_MS);

  test(`${HANDLE_KEYS.join(", ")}: a handle at the limit registers, logs in and is befriended, echoed unchanged`, async () => {
    const [handle] = HANDLE.at;
    const password = `pw-${crypto.randomUUID()}`;
    expect(must(await register({ handle, password }), 201, "register").user.handle).toBe(handle);
    expect(must(await login(handle, password), 200, "login").user.handle).toBe(handle);
    expect(must(await post("/friend-requests", { handle }), 201, "send friend request").to.handle).toBe(handle);
  }, TEST_TIMEOUT_MS);

  test(`${HANDLE_KEYS.join(", ")}: a handle one past the limit is 400`, async () => {
    must(await register({ handle: HANDLE.beyond }), 400, "register");
    must(await login(HANDLE.beyond, "pw-not-checked"), 400, "login");
    must(await post("/friend-requests", { handle: HANDLE.beyond }), 400, "send friend request");
  }, TEST_TIMEOUT_MS);

  for (const password of PASSWORD.at) {
    test(`${PASSWORD_KEYS.join(", ")}: ${label(password)} registers and logs in; changing only the last code point is 401`, async () => {
      const handle = `b_${hex(20)}`;
      must(await register({ handle, password }), 201, "register");
      must(await login(handle, password), 200, "login with the password");
      must(await login(handle, lastReplaced(password)), 401, "login with only the last code point changed");
    }, TEST_TIMEOUT_MS);
  }

  test(`${PASSWORD_KEYS.join(", ")}: ${label(PASSWORD.beyond)}, one past the limit, is 400`, async () => {
    must(await register({ password: PASSWORD.beyond }), 400, "register");
    must(await login(A.handle, PASSWORD.beyond), 400, "login");
  }, TEST_TIMEOUT_MS);

  test(`${messagesKey}: ${label(MESSAGES.at[0])} at the limit is 200`, async () => {
    must(await chatWith({ model: await borrowedModel(), messages: MESSAGES.at[0] }), 200, messagesKey);
  }, TEST_TIMEOUT_MS);

  test(`${messagesKey}: ${label(MESSAGES.beyond)}, one past the limit, is a final 400 validation_failed on messages`, async () => {
    const res = await chatWith({ model: await borrowedModel(), messages: MESSAGES.beyond });
    expectFinal(res, 400, "validation_failed");
    expect(res.body.error.fields?.messages).toBeString();
  }, TEST_TIMEOUT_MS);

  test(`proxyChatCompletions body:messages[].content: a message of ${CONTENT_PARTS_LIMIT} content parts is 200`, async () => {
    must(await chatWith({ model: await borrowedModel(), messages: partsMessage(CONTENT_PARTS_LIMIT) }), 200, "content parts at the limit");
  }, TEST_TIMEOUT_MS);

  test(`proxyChatCompletions body:messages[].content: a message of ${CONTENT_PARTS_LIMIT + 1} content parts is a final 400 validation_failed`, async () => {
    expectFinal(await chatWith({ model: await borrowedModel(), messages: partsMessage(CONTENT_PARTS_LIMIT + 1) }), 400, "validation_failed");
  }, TEST_TIMEOUT_MS);

  test(`proxyChatCompletions body:messages: ${CONTENT_PARTS_TOTAL_LIMIT} content parts in all, none over ${CONTENT_PARTS_LIMIT} per message, is 200`, async () => {
    must(await chatWith({ model: await borrowedModel(), messages: fullMessages(CONTENT_PARTS_TOTAL_LIMIT) }), 200, "content parts in all at the limit");
  }, TEST_TIMEOUT_MS);

  test(`proxyChatCompletions body:messages: ${CONTENT_PARTS_TOTAL_LIMIT + 1} content parts in all, none over ${CONTENT_PARTS_LIMIT} per message, is a final 400 validation_failed`, async () => {
    expectFinal(await chatWith({ model: await borrowedModel(), messages: fullMessages(CONTENT_PARTS_TOTAL_LIMIT + 1) }), 400, "validation_failed");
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
    for (const keyword of ["maximum", "minimum"]) {
      const { at, beyond } = LIST_VALUES.get(`${op.id} query:limit ${keyword}`)!;
      test(`${op.id} query:limit ${keyword}: limit=${at[0]} is 200 and limit=${beyond} is 400`, async () => {
        must(await call("GET", `${await listPath(op.path)}?limit=${at[0]}`, { session: A.session }), 200, `limit=${at[0]}`);
        must(await call("GET", `${await listPath(op.path)}?limit=${beyond}`, { session: A.session }), 400, `limit=${beyond}`);
      }, TEST_TIMEOUT_MS);
    }
    const cursor = LIST_VALUES.get(`${op.id} query:cursor maxLength`)!.beyond;
    test(`${op.id} query:cursor maxLength: a cursor of ${label(cursor)}, one past the limit, is 400`, async () => {
      must(await call("GET", `${await listPath(op.path)}?cursor=${cursor}`, { session: A.session }), 400, "long cursor");
    }, TEST_TIMEOUT_MS);
  }

  // Not listApiKeys: a user holds at most 25 active keys, fewer than a full page.
  test("listGroups query:limit maximum: a full page is exactly the limit and the next page holds the rest", async () => {
    const pageSize = limit("listGroups query:limit maximum");
    const owner = await newUser();
    await createMany(pageSize + 1, (i) => post("/groups", { name: `bnd ${i}` }, owner), "create group");
    const first = must(await call("GET", `/groups?limit=${pageSize}`, { session: owner.session }), 200, "first page");
    expect(first.items).toHaveLength(pageSize);
    expect(first.next_cursor).toBeString();
    const second = must(
      await call("GET", `/groups?limit=${pageSize}&cursor=${encodeURIComponent(first.next_cursor)}`, { session: owner.session }),
      200,
      "second page",
    );
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor ?? null).toBeNull();
    expect(new Set([...first.items, ...second.items].map((g: Json) => g.id)).size).toBe(pageSize + 1);
  }, TEST_TIMEOUT_MS);
});
