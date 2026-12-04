import { describe, expect, test } from "bun:test";
import {
  BASE,
  TEST_TIMEOUT_MS,
  type User,
  befriend,
  call,
  createMockProvider,
  expectRejected,
  friendsPair,
  listed,
  must,
  newUser,
  randomHex,
} from "./helpers";

const MODEL = "e2e-idem-model";

function post(user: User, path: string, key: string, body: unknown) {
  return call("POST", path, { session: user.session, headers: { "idempotency-key": key }, body });
}

describe.skipIf(!BASE)("Idempotency-Key reused with a different body", () => {
  test(
    "POST /shares is 409 idempotency_conflict and creates no second share",
    async () => {
      const { lender, borrower } = await friendsPair();
      const provider = (await createMockProvider(lender, [MODEL])).provider;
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
      const provider = (await createMockProvider(lender, [MODEL])).provider;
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

describe.skipIf(!BASE)("Idempotency-Key reused with the same body after a 2xx", () => {
  test(
    "POST /shares replays the original 201 and body and creates no second share",
    async () => {
      const { lender, borrower } = await friendsPair();
      const provider = (await createMockProvider(lender, [MODEL])).provider;
      const key = `e2e-idem-${randomHex(8)}`;
      const body = {
        provider_id: provider.id,
        grantee: { type: "user", id: borrower.id },
        approval_mode: "auto",
        ends_at: new Date(Date.now() + 3_600_000).toISOString(),
        models: [MODEL],
      };
      const share = must(await post(lender, "/shares", key, body), 201, "create share");

      expect(must(await post(lender, "/shares", key, body), 201, "replay")).toEqual(share);
      const shares = (await listed(lender, "/shares")).filter((s) => s.provider?.id === provider.id);
      expect(shares.map((s) => s.id)).toEqual([share.id]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "POST /share-requests replays the original 201 and body and creates no second request",
    async () => {
      const { lender, borrower } = await friendsPair();
      const provider = (await createMockProvider(lender, [MODEL])).provider;
      const key = `e2e-idem-${randomHex(8)}`;
      const body = { provider_id: provider.id, terms: { ends_at: new Date(Date.now() + 3_600_000).toISOString(), models: [MODEL] } };
      const asked = must(await post(borrower, "/share-requests", key, body), 201, "create share request");

      expect(must(await post(borrower, "/share-requests", key, body), 201, "replay")).toEqual(asked);
      const requests = (await listed(borrower, "/share-requests?direction=outgoing")).filter((r) => r.provider_id === provider.id);
      expect(requests.map((r) => r.id)).toEqual([asked.id]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("Idempotency-Key reused after an error", () => {
  test(
    "a POST /share-requests that was 404 runs again on retry and creates the request once the provider is visible",
    async () => {
      const [owner, asker] = [await newUser(), await newUser()];
      const provider = (await createMockProvider(owner, [MODEL])).provider;
      const key = `e2e-idem-${randomHex(8)}`;
      const body = { provider_id: provider.id, terms: { ends_at: new Date(Date.now() + 3_600_000).toISOString(), models: [MODEL] } };
      expectRejected(await post(asker, "/share-requests", key, body), 404, "not_found");

      await befriend(asker, owner);
      const asked = must(await post(asker, "/share-requests", key, body), 201, "retry after befriending");
      const requests = (await listed(asker, "/share-requests?direction=outgoing")).filter((r) => r.provider_id === provider.id);
      expect(requests.map((r) => r.id)).toEqual([asked.id]);
    },
    TEST_TIMEOUT_MS,
  );
});
