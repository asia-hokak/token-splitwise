import { beforeAll, describe, expect, test } from "bun:test";
import { BASE, RESPONSE_CLASSES, call, expectHsts, sampleResponses, type Res, type ResponseClass } from "./helpers";

const TLS = Boolean(process.env.TS_E2E_TLS_CA);
if (BASE && !TLS) console.warn("tests/security/tls: skipped: run e2e-env.sh --tls");

describe.skipIf(!BASE || !TLS)("server-side TLS", () => {
  let responses: Record<ResponseClass, Res>;

  beforeAll(async () => {
    responses = await sampleResponses();
  });

  test("the base URL is https", () => {
    expect(new URL(BASE!).protocol).toBe("https:");
  });

  test("GET /healthz over https returns the contract's body", async () => {
    const res = await call("GET", "/healthz");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });

  test.each(RESPONSE_CLASSES)("%s has HSTS over https", (name) => {
    expectHsts(responses[name]);
  });

  test("plain http to the TLS port gets 400, not the API", async () => {
    const res = await fetch(`http://${new URL(BASE!).host}/healthz`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Client sent an HTTP request to an HTTPS server");
  });
});
