import { beforeAll, describe, expect, test } from "bun:test";
import { type Json, type Pair, TEST_TIMEOUT_MS, call, createMockProvider, friendsPair, must, nano } from "../../e2e/helpers";
import { modelRows, slash } from "./helpers";

const SHARE_MODEL = "plugin-lend-share";
const ASK_MODEL = "plugin-lend-ask";
const DAY_MS = 86_400_000;

describe.skipIf(!process.env.TS_E2E_BASE_URL)("/lend against the server", () => {
  let pair: Pair;
  let borrowerName: string;

  const shares = async (): Promise<Json[]> =>
    must(await call("GET", "/shares?limit=100", { session: pair.lender.session }), 200, "list shares").items;
  const shareStatus = async (id: string) =>
    must(await call("GET", `/shares/${id}`, { session: pair.lender.session }), 200, "get share").status;

  beforeAll(async () => {
    pair = await friendsPair();
    borrowerName = `E2E ${pair.borrower.handle}`;
  });

  test(
    "shares a provider (auto, $1.50, 7 days), listing a model with no display name by its id alone, then pauses and resumes it",
    async () => {
      const { provider } = await createMockProvider(pair.lender, [SHARE_MODEL]);
      const shared = Date.now();
      const created = await slash(pair.lender, "lend", [
        "Share a provider",
        provider.display_name,
        borrowerName,
        "All models",
        "7 days",
        "1.50",
        "Right away",
        true,
      ]);
      expect(created.toasts.map((t) => t.title)).toEqual(["Shared"]);
      expect(modelRows(created.shown)).toEqual([{ title: SHARE_MODEL, description: undefined }]);

      const mine = (await shares()).filter((s) => s.provider.id === provider.id);
      expect(mine).toHaveLength(1);
      const [share] = mine;
      expect(share.grantee).toMatchObject({ type: "user", id: pair.borrower.id });
      expect(share.approval_mode).toBe("auto");
      expect(share.status).toBe("active");
      expect(share.terms.models).toEqual([SHARE_MODEL]);
      expect(nano(share.terms.usd_limit)).toBe(1_500_000_000n);
      const ends = Date.parse(share.terms.ends_at);
      expect(ends).toBeGreaterThanOrEqual(shared + 7 * DAY_MS - 1_000);
      expect(ends).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS + 1_000);

      const row = `${provider.display_name} → ${borrowerName}`;
      const paused = await slash(pair.lender, "lend", ["Your shares", row, "Pause"]);
      expect(paused.toasts.map((t) => t.message)).toEqual([`${row} is now paused.`]);
      expect(await shareStatus(share.id)).toBe("paused");

      await slash(pair.lender, "lend", ["Your shares", row, "Resume"]);
      expect(await shareStatus(share.id)).toBe("active");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "accepting a borrower's request gives them an active share on the asked terms",
    async () => {
      const { provider } = await createMockProvider(pair.lender, [ASK_MODEL]);
      const terms = {
        ends_at: new Date(Date.now() + 2 * DAY_MS).toISOString(),
        models: [ASK_MODEL],
        usd_limit: { amount: "3", currency: "USD" },
      };
      const request = must(
        await call("POST", "/share-requests", {
          session: pair.borrower.session,
          headers: { "idempotency-key": crypto.randomUUID() },
          body: { provider_id: provider.id, terms },
        }),
        201,
        "ask for access",
      );

      const answered = await slash(pair.lender, "lend", [
        "Requests for access",
        `${provider.display_name} · asked by ${borrowerName}`,
        "Accept",
      ]);
      expect(answered.toasts.map((t) => t.title)).toEqual(["Request accepted"]);

      const outgoing = must(
        await call("GET", "/share-requests?direction=outgoing", { session: pair.borrower.session }),
        200,
        "list requests",
      ).items;
      expect(outgoing.find((r: Json) => r.id === request.id)?.status).toBe("accepted");
      const granted = (await shares()).filter((s) => s.provider.id === provider.id);
      expect(granted).toHaveLength(1);
      expect(granted[0].grantee.id).toBe(pair.borrower.id);
      expect(granted[0].status).toBe("active");
      expect(granted[0].terms.models).toEqual([ASK_MODEL]);
      expect(nano(granted[0].terms.usd_limit)).toBe(3_000_000_000n);
      expect(Date.parse(granted[0].terms.ends_at)).toBe(Date.parse(terms.ends_at));
    },
    TEST_TIMEOUT_MS,
  );
});
