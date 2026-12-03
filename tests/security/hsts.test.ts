import { beforeAll, describe, expect, test } from "bun:test";
import { BASE, RESPONSE_CLASSES, sampleResponses, type Res, type ResponseClass } from "./helpers";

const HTTPS_PUBLIC_URL = process.env.TS_E2E_HTTPS_PUBLIC_URL === "1";
if (BASE && !HTTPS_PUBLIC_URL) {
  console.warn("tests/security/hsts: https public URL tests skipped: run e2e-env.sh --https-public-url");
}

describe.skipIf(!BASE)("Strict-Transport-Security", () => {
  let responses: Record<ResponseClass, Res>;

  beforeAll(async () => {
    responses = await sampleResponses();
  });

  test.skipIf(HTTPS_PUBLIC_URL).each(RESPONSE_CLASSES)("%s has no HSTS over plain http", (name) => {
    expect(responses[name].headers.get("strict-transport-security")).toBeNull();
  });

  test.skipIf(!HTTPS_PUBLIC_URL).each(RESPONSE_CLASSES)("%s has HSTS when TS_PUBLIC_URL is https", (name) => {
    expect(responses[name].headers.get("strict-transport-security") ?? "").not.toBe("");
  });
});
