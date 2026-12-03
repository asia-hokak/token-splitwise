// Parsed YAML: callers narrow what they read.
export type Json = any;
export type Schema = Record<string, Json>;

export const CONTRACT_PATH = "contracts/openapi.yaml";
export const contract: Json = Bun.YAML.parse(await Bun.file(`${import.meta.dir}/../../../${CONTRACT_PATH}`).text());

export function resolve(ref: string): Json {
  if (!ref.startsWith("#/components/")) {
    throw new Error(`unsupported $ref "${ref}": only local #/components/... refs are supported`);
  }
  let node: Json = contract;
  for (const raw of ref.slice(2).split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, key)) {
      throw new Error(`unresolved $ref "${ref}" in ${CONTRACT_PATH}`);
    }
    node = node[key];
  }
  return node;
}

export function deref(node: Json): Json {
  const seen = new Set<string>();
  while (typeof node?.$ref === "string") {
    if (seen.has(node.$ref)) throw new Error(`circular $ref "${node.$ref}"`);
    seen.add(node.$ref);
    node = resolve(node.$ref);
  }
  return node;
}

export type Operation = { id: string; method: string; path: string; prefix: string; spec: Json };

const METHODS = ["get", "put", "post", "patch", "delete"];

export function operations(): Operation[] {
  const rootServer: string = contract.servers[0].url;
  return Object.entries(contract.paths as Record<string, Json>).flatMap(([path, item]) =>
    METHODS.filter((m) => item[m]).map((method) => ({
      id: item[method].operationId,
      method,
      path,
      prefix: new URL(item.servers?.[0]?.url ?? rootServer).pathname.replace(/\/$/, ""),
      spec: item[method],
    })),
  );
}

const ANNOTATIONS = ["description", "examples", "default", "readOnly", "writeOnly"];
const KEYWORDS = new Set([
  "$ref", "type", "required", "properties", "additionalProperties", "items", "enum", "const", "pattern",
  "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "format", "allOf", "oneOf",
  "unevaluatedProperties", ...ANNOTATIONS,
]);
// Unquoted commas in two flow-mapping descriptions (ApiKey.prefix, UsageEvent.own_resource) split
// them into null-valued keys. Drop each entry once the contract quotes that description.
const KNOWN_CONTRACT_DEFECTS = new Set(["for recognition.", "creates no debt."]);
const TYPES = new Set(["null", "boolean", "string", "number", "integer", "object", "array"]);
const FORMATS: Record<string, (s: string) => boolean> = { "date-time": isDateTime, uri: (s) => URL.canParse(s) };

function checkKeywords(schema: Schema, at: string): void {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new Error(`${at}: schema must be an object, got ${show(schema)}`);
  }
  for (const [key, value] of Object.entries(schema)) {
    if (KEYWORDS.has(key) || (KNOWN_CONTRACT_DEFECTS.has(key) && value === null)) continue;
    throw new Error(`${at}: unsupported schema keyword "${key}"`);
  }
  for (const t of schema.type === undefined ? [] : [schema.type].flat()) {
    if (!TYPES.has(t)) throw new Error(`${at}: unsupported type "${t}"`);
  }
  if (schema.format !== undefined && !Object.hasOwn(FORMATS, schema.format)) {
    throw new Error(`${at}: unsupported format "${schema.format}"`);
  }
  if (schema.unevaluatedProperties !== undefined && schema.unevaluatedProperties !== false) {
    throw new Error(`${at}: only unevaluatedProperties: false is supported`);
  }
}

export function assertSupported(schema: Schema, at = "$", seen = new Set<string>()): void {
  checkKeywords(schema, at);
  if (schema.$ref && !seen.has(schema.$ref)) {
    seen.add(schema.$ref);
    assertSupported(resolve(schema.$ref), schema.$ref, seen);
  }
  for (const [key, sub] of Object.entries(schema.properties ?? {})) assertSupported(sub as Schema, `${at}.properties.${key}`, seen);
  if (typeof schema.additionalProperties === "object") assertSupported(schema.additionalProperties, `${at}.additionalProperties`, seen);
  if (schema.items) assertSupported(schema.items, `${at}.items`, seen);
  for (const k of ["allOf", "oneOf"]) (schema[k] ?? []).forEach((sub: Schema, i: number) => assertSupported(sub, `${at}.${k}[${i}]`, seen));
  if (schema.unevaluatedProperties === false) declaredProperties(schema, at);
}

export function validate(schema: Schema, value: unknown, at = "$"): string[] {
  checkKeywords(schema, at);
  const errors: string[] = [];
  if (schema.$ref) errors.push(...validate(resolve(schema.$ref), value, at));
  if (schema.type !== undefined) {
    const types: string[] = [schema.type].flat();
    if (!types.some((t) => hasType(value, t))) return [...errors, `${at}: expected type ${types.join(" | ")}, got ${show(value)}`];
  }
  if (schema.enum && !schema.enum.some((e: unknown) => Bun.deepEquals(e, value))) {
    errors.push(`${at}: ${show(value)} is not one of ${show(schema.enum)}`);
  }
  if ("const" in schema && !Bun.deepEquals(schema.const, value)) errors.push(`${at}: expected ${show(schema.const)}, got ${show(value)}`);

  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) errors.push(`${at}: shorter than minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && length > schema.maxLength) errors.push(`${at}: longer than maxLength ${schema.maxLength}`);
    if (schema.pattern !== undefined && !regex(schema.pattern).test(value)) {
      errors.push(`${at}: ${show(value)} does not match pattern ${schema.pattern}`);
    }
    if (schema.format !== undefined && !FORMATS[schema.format](value)) errors.push(`${at}: ${show(value)} is not a valid ${schema.format}`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: ${value} is below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: ${value} is above maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: fewer than minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: more than maxItems ${schema.maxItems}`);
    if (schema.items) value.forEach((item, i) => errors.push(...validate(schema.items, item, `${at}[${i}]`)));
  }
  if (isObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${at}: missing required property "${key}"`);
    }
    const properties: Record<string, Schema> = schema.properties ?? {};
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) errors.push(...validate(properties[key], item, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected property "${key}"`);
      else if (typeof schema.additionalProperties === "object") errors.push(...validate(schema.additionalProperties, item, `${at}.${key}`));
    }
    if (schema.unevaluatedProperties === false) {
      const declared = declaredProperties(schema, at);
      for (const key of Object.keys(value)) {
        if (declared !== "all" && !declared.has(key)) errors.push(`${at}: unevaluated property "${key}"`);
      }
    }
  }
  for (const sub of schema.allOf ?? []) errors.push(...validate(sub, value, at));
  if (schema.oneOf) {
    const results = schema.oneOf.map((sub: Schema) => validate(sub, value, at));
    const matched = results.filter((r: string[]) => r.length === 0).length;
    if (matched !== 1) {
      const why = matched === 0 ? `: ${results.map((r: string[]) => r[0]).join("; ")}` : "";
      errors.push(`${at}: must match exactly one oneOf branch, matched ${matched}${why}`);
    }
  }
  return errors;
}

// Only properties/allOf/$ref annotations are collected: a oneOf beside it would need per-branch results.
function declaredProperties(schema: Schema, at: string): Set<string> | "all" {
  if (schema.oneOf) throw new Error(`${at}: unevaluatedProperties with oneOf is not supported`);
  if (schema.additionalProperties !== undefined) return "all";
  const keys = new Set(Object.keys(schema.properties ?? {}));
  for (const sub of [...(schema.$ref ? [resolve(schema.$ref)] : []), ...(schema.allOf ?? [])]) {
    const inner = declaredProperties(sub, at);
    if (inner === "all") return "all";
    for (const k of inner) keys.add(k);
  }
  return keys;
}

function hasType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "integer":
      return Number.isInteger(value);
    case "number":
      return Number.isFinite(value);
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    default:
      return typeof value === type;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const regexCache = new Map<string, RegExp>();
function regex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) regexCache.set(pattern, (re = new RegExp(pattern, "u")));
  return re;
}

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/;

function isDateTime(s: string): boolean {
  const m = DATE_TIME.exec(s);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const offsetOk = m[8] === undefined || (Number(m[8]) <= 23 && Number(m[9]) <= 59);
  return days !== undefined && day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 60 && offsetOk;
}

export function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}
