import { describe, expect, test } from "bun:test";
import { BASE, type Json, TEST_TIMEOUT_MS, type User, call, expectRejected, friendsPair, mockUpstream, must, randomHex } from "./helpers";

const MODEL = "e2e-idem-model";

function post(user: User, path: string, key: string, body: unknown) {
  return call("POST", path, { session: user.session, headers: { "idempotency-key": key }, body });
}

async function listed(user: User, path: string): Promise<Json[]> {
  return must(await call("GET", `${path}${path.includes("?") ? "&" : "?"}limit=100`, { session: user.session }), 200, `GET ${path}`).items;
}

async function visibleProvider(owner: User): Promise<Json> {
  return must(
    await call("POST", "/providers", {
      session: owner.session,
      body: {
        kind: "openai_compatible",
        display_name: `e2e idem ${randomHex(3)}`,
        base_url: `${(await mockUpstream()).url}/v1`,
        credential: `e2e-cred-${crypto.randomUUID()}`,
        models: [MODEL],
        visibility: "friends",
      },
    }),
    201,
    "create provider",
  );
}

describe.skipIf(!BASE)("Idempotency-Key reused with a different body", () => {
  test(
    "POST /shares is 409 idempotency_conflict and creates no second share",
    async () => {
      const { lender, borrower } = await friendsPair();
      const provider = await visibleProvider(lender);
      const key = `e2e-idem-${randomHex(8)}`;
      const body = {
        provider_id: provider.id,
        grantee: { type: "user", id: borrower.id },
        approval_mode: "auto",
        ends_at: new Date(Date.now() + 3_600_000).toISOString(),
        models: [MODEL],
      };
      const share = must(await post(lender, "/shares", key, body), 201, "create share");

      expectRejected(await post(lender, "/shares", key, { ...body, request_limit: 5 }), 409, "idempotency_conflict");
      const shares = (await listed(lender, "/shares")).filter((s) => s.provider?.id === provider.id);
      expect(shares.map((s) => s.id)).toEqual([share.id]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "POST /share-requests is 409 idempotency_conflict and creates no second request",
    async () => {
      const { lender, borrower } = await friendsPair();
      const provider = await visibleProvider(lender);
      const key = `e2e-idem-${randomHex(8)}`;
      const body = { provider_id: provider.id, terms: { ends_at: new Date(Date.now() + 3_600_000).toISOString(), models: [MODEL] } };
      const asked = must(await post(borrower, "/share-requests", key, body), 201, "create share request");

      expectRejected(await post(borrower, "/share-requests", key, { ...body, message: "changed" }), 409, "idempotency_conflict");
      const requests = (await listed(borrower, "/share-requests?direction=outgoing")).filter((r) => r.provider_id === provider.id);
      expect(requests.map((r) => r.id)).toEqual([asked.id]);
    },
    TEST_TIMEOUT_MS,
  );
});
