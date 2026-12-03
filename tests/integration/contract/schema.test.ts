import { describe, expect, test } from "bun:test";
import { type Json, type Schema, assertSupported, contract, deref, operations, resolve, validate } from "./schema";

const cases: [string, Schema, unknown, unknown][] = [
  ["type", { type: "integer" }, 3, 3.5],
  ["type array", { type: ["string", "null"] }, null, 1],
  ["required", { type: "object", required: ["a"] }, { a: 1 }, { b: 1 }],
  ["properties", { properties: { a: { type: "string" } } }, { a: "x" }, { a: 1 }],
  ["additionalProperties false", { properties: { a: {} }, additionalProperties: false }, { a: 1 }, { a: 1, b: 2 }],
  ["additionalProperties schema", { additionalProperties: { type: "integer" } }, { x: 1 }, { x: "1" }],
  ["items", { items: { type: "string" } }, ["a"], ["a", 2]],
  ["enum", { enum: ["a", "b"] }, "b", "c"],
  ["const", { const: "ok" }, "ok", "ko"],
  ["pattern", { pattern: "^[a-z]+$" }, "abc", "aBc"],
  ["minimum", { minimum: 1 }, 1, 0],
  ["maximum", { maximum: 100 }, 100, 101],
  ["minLength", { minLength: 2 }, "ab", "a"],
  ["maxLength", { maxLength: 2 }, "ab", "abc"],
  ["minItems", { minItems: 1 }, [1], []],
  ["maxItems", { maxItems: 1 }, [1], [1, 2]],
  ["format date-time", { format: "date-time" }, "2026-02-28T23:59:60.5+05:30", "2026-02-29T00:00:00Z"],
  ["format uri", { format: "uri" }, "http://127.0.0.1:1/v1", "/v1"],
  ["allOf", { allOf: [{ required: ["a"] }, { required: ["b"] }] }, { a: 1, b: 1 }, { a: 1 }],
  ["oneOf", { oneOf: [{ type: "string" }, { type: "null" }] }, null, 1],
  ["oneOf overlap", { oneOf: [{ minimum: 0 }, { maximum: 10 }] }, 20, 5],
  ["$ref", { $ref: "#/components/schemas/Id" }, "01JD_x-y", "has space"],
  [
    "unevaluatedProperties false",
    { allOf: [{ properties: { a: {} } }, { $ref: "#/components/schemas/Page" }], unevaluatedProperties: false },
    { a: 1, next_cursor: null },
    { a: 1, b: 2 },
  ],
];

describe("schema validator", () => {
  for (const [name, schema, valid, invalid] of cases) {
    test(`${name} accepts a valid value and rejects an invalid one`, () => {
      expect(validate(schema, valid)).toEqual([]);
      expect(validate(schema, invalid).length).toBeGreaterThan(0);
    });
  }

  test("errors carry the JSON path of the offending value", () => {
    const schema = { type: "object", properties: { items: { type: "array", items: { $ref: "#/components/schemas/Money" } } } };
    expect(validate(schema, { items: [{ amount: "1.5", currency: "USD" }, { amount: 1.5, currency: "USD" }] })).toEqual([
      "$.items[1].amount: expected type string, got 1.5",
    ]);
  });

  test("date-time rejects impossible calendar values and missing offsets", () => {
    for (const bad of ["2026-13-01T00:00:00Z", "2026-04-31T00:00:00Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00", "2026-01-01"]) {
      expect(validate({ format: "date-time" }, bad)).not.toEqual([]);
    }
  });

  test("PositiveMoney rejects zero and negative amounts", () => {
    const positive = { $ref: "#/components/schemas/PositiveMoney" };
    expect(validate(positive, { amount: "0.000000001", currency: "USD" })).toEqual([]);
    for (const amount of ["0", "0.00", "-1"]) expect(validate(positive, { amount, currency: "USD" })).not.toEqual([]);
  });

  test("unsupported keywords, types, formats and refs fail loudly", () => {
    expect(() => validate({ anyOf: [] }, 1)).toThrow('unsupported schema keyword "anyOf"');
    expect(() => validate({ "creates no debt.": null }, 1)).toThrow('unsupported schema keyword "creates no debt."');
    expect(() => validate({ type: "int" }, 1)).toThrow('unsupported type "int"');
    expect(() => validate({ format: "email" }, "a")).toThrow('unsupported format "email"');
    expect(() => validate({ unevaluatedProperties: { type: "string" } }, {})).toThrow("only unevaluatedProperties: false");
    expect(() => validate({ oneOf: [{}], unevaluatedProperties: false }, {})).toThrow("unevaluatedProperties with oneOf");
    expect(() => validate({ $ref: "other.yaml#/X" }, 1)).toThrow("only local #/components/");
    expect(() => validate({ $ref: "#/components/schemas/Nope" }, 1)).toThrow("unresolved $ref");
    expect(() => assertSupported({ properties: { a: { items: { if: {} } } } })).toThrow('$.properties.a.items: unsupported schema keyword "if"');
  });
});

describe("contract", () => {
  for (const name of Object.keys(contract.components.schemas)) {
    test(`components.schemas.${name} uses only supported keywords`, () => {
      assertSupported({ $ref: `#/components/schemas/${name}` });
    });
  }

  test("every $ref in the contract resolves", () => {
    const refs: string[] = [];
    const walk = (node: Json) => {
      if (typeof node !== "object" || node === null) return;
      if (typeof node.$ref === "string") refs.push(node.$ref);
      Object.values(node).forEach(walk);
    };
    walk(contract);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(() => resolve(ref)).not.toThrow();
  });

  test("every operation's responses, parameters and request body resolve to supported schemas", () => {
    const ids = new Set<string>();
    for (const op of operations()) {
      expect(op.id).toBeString();
      expect(ids.has(op.id)).toBe(false);
      ids.add(op.id);
      expect(Object.keys(op.spec.responses).length).toBeGreaterThan(0);
      for (const [status, ref] of Object.entries(op.spec.responses)) {
        const response = deref(ref);
        if (typeof response?.description !== "string") throw new Error(`${op.id} ${status}: not a Response object`);
        for (const media of Object.values(response.content ?? {}) as Json[]) assertSupported(media.schema, `${op.id} ${status}`);
        for (const header of Object.values(response.headers ?? {}) as Json[]) assertSupported(header.schema, `${op.id} ${status}`);
      }
      for (const param of op.spec.parameters ?? []) assertSupported(deref(param).schema, `${op.id} parameter`);
      for (const media of Object.values(op.spec.requestBody?.content ?? {}) as Json[]) assertSupported(media.schema, `${op.id} body`);
    }
  });

  test("management paths are served under /api, /healthz and /v1/* at the root", () => {
    for (const op of operations()) {
      expect(`${op.id} ${op.prefix}`).toBe(`${op.id} ${op.path === "/healthz" || op.path.startsWith("/v1/") ? "" : "/api"}`);
    }
  });
});
