import { describe, expect, test } from "bun:test";
import { BASE, call, createApiKey, errorOf, expectStatus, MODEL, rand, registerUser, type Res, syntheticCredential } from "./helpers";

const STUB = process.env.TS_E2E_DNS_STUB_URL;
if (BASE && !STUB) {
  console.warn("tests/security/rebinding skipped: TS_E2E_DNS_STUB_URL is unset (run e2e-env.sh --dns-stub)");
}

type StubStats = { a_queries: Record<string, number>; trap_connections: number };

async function stubStats(): Promise<StubStats> {
  const res = await fetch(`${STUB}/`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`DNS stub stats returned ${res.status}`);
  return (await res.json()) as StubStats;
}

// tests/scripts/dns-stub.go answers a name's first A query with 1.1.1.1 and every later one with
// 127.0.0.1, where its trap on port 443 counts connections. The public answer is made harmless by
// the --internal Docker network the server runs on, which has no route out: a dial to 1.1.1.1 fails
// with ENETUNREACH before any packet leaves the host, whatever port the server picks. An unserved
// port such as 1.1.1.1:9 would still send SYNs to a real host.
describe.skipIf(!BASE || !STUB)("DNS rebinding of an openai_compatible base_url", () => {
  test("a host that rebinds to loopback after validation is never dialled", async () => {
    const user = await registerUser();
    const host = `${rand()}.rebind.test`;
    const created = await call("POST", "/providers", {
      token: user.token,
      body: {
        kind: "openai_compatible",
        display_name: `sec rebind ${rand()}`,
        base_url: `https://${host}/v1`,
        credential: syntheticCredential(),
        models: [MODEL],
        visibility: "private",
      },
    });
    expectStatus(created, 201, 400);
    let proxied: Res | undefined;
    if (created.status === 201) {
      const key = (await createApiKey(user)).secret;
      proxied = await call("POST", "/v1/chat/completions", {
        token: key,
        body: { model: `${created.body.id}/${MODEL}`, messages: [{ role: "user", content: "synthetic" }], max_tokens: 16 },
        allow5xx: true,
      });
    }

    const stats = await stubStats();
    // Checked at registration and re-checked at connect time (contract, ProviderCreate.base_url),
    // so the server must have asked at least twice and seen the loopback answer.
    expect(stats.a_queries[host] ?? 0, `A queries for ${host}`).toBeGreaterThanOrEqual(2);
    expect(stats.trap_connections, "connections to the loopback trap").toBe(0);
    if (proxied) {
      expectStatus(proxied, 502);
      expect(errorOf(proxied).code).toBe("upstream_blocked");
      expect(proxied.headers.get("x-should-retry")).toBe("false");
    }
  });
});
