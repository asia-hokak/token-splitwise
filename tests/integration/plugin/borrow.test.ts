import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  type Json,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  call,
  createMockProvider,
  createShare,
  friendsPair,
  lend,
  must,
  nano,
} from "../../e2e/helpers";
import { modelRows, selectOptions, slash } from "./helpers";

const ASK_MODEL = "plugin-borrow-ask";
const DAY_MS = 86_400_000;

describe.skipIf(!BASE)("/borrow against the server", () => {
  let pair: Pair;
  let shared: Json;
  let unshared: Json;

  beforeAll(async () => {
    pair = await friendsPair();
    ({ provider: shared } = await lend(pair, [PRICED_MODEL], { models: [PRICED_MODEL] }));
    ({ provider: unshared } = await createMockProvider(pair.lender, [ASK_MODEL]));
  });

  test(
    "lists the shared provider as ready with its model named as /models shows it, and the unshared one as Ask",
    async () => {
      const tui = await slash(pair.borrower, "borrow", [shared.display_name]);

      const footers = Object.fromEntries(selectOptions(tui.shown, "Shared with you").map((o) => [o.title, o.footer]));
      expect(footers).toEqual({ [shared.display_name]: "ready", [unshared.display_name]: "Ask" });
      const ready = tui.shown.at(-1);
      expect(ready?.kind).toBe("alert");
      expect(ready?.title).toBe(`${shared.display_name} is ready to use`);
      expect(ready?.message).toContain(`Pick it in /models:\n  ${PRICED_MODEL} · ${pair.lender.handle}'s ${shared.display_name}\n`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask lists a model with no display name by its id alone, and with a USD limit creates a pending request the lender sees with the same terms",
    async () => {
      const asked = Date.now();
      const tui = await slash(pair.borrower, "borrow", [unshared.display_name, "All models", "7 days", "2.50", true]);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Request sent"]);
      expect(modelRows(tui.shown)).toEqual([{ title: ASK_MODEL, description: undefined }]);

      const incoming = must(
        await call("GET", "/share-requests?direction=incoming&status=pending", { session: pair.lender.session }),
        200,
        "list incoming requests",
      ).items;
      expect(incoming).toHaveLength(1);
      const [request] = incoming;
      expect(request.requester.id).toBe(pair.borrower.id);
      expect(request.provider_id).toBe(unshared.id);
      expect(request.terms.models).toEqual([ASK_MODEL]);
      expect(nano(request.terms.usd_limit)).toBe(2_500_000_000n);
      const ends = Date.parse(request.terms.ends_at);
      expect(ends).toBeGreaterThanOrEqual(asked + 7 * DAY_MS - 1_000);
      expect(ends).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS + 1_000);

      const again = await slash(pair.borrower, "borrow", [undefined]);
      expect(selectOptions(again.shown, "Shared with you").find((o) => o.title === unshared.display_name)?.footer).toBe("requested");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask on an ask share that starts tomorrow creates a pending request for it",
    async () => {
      const own = await friendsPair();
      const { provider } = await createMockProvider(own.lender, [PRICED_MODEL]);
      const now = Date.now();
      const terms = { models: [PRICED_MODEL], starts_at: new Date(now + DAY_MS).toISOString(), ends_at: new Date(now + 2 * DAY_MS).toISOString() };
      const share = await createShare(own.lender, provider.id, own.borrower, terms, "ask");
      expect(share.status).toBe("scheduled");

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "All models", "7 days", "", true]);
      expect(selectOptions(tui.shown, "Shared with you").map((o) => o.footer)).toEqual(["scheduled, on request"]);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Request sent"]);

      const outgoing = must(
        await call("GET", "/share-requests?direction=outgoing&status=pending", { session: own.borrower.session }),
        200,
        "list outgoing requests",
      ).items;
      expect(outgoing).toHaveLength(1);
      expect(outgoing[0].provider_id).toBe(provider.id);
      expect(outgoing[0].terms.models).toEqual([PRICED_MODEL]);
    },
    TEST_TIMEOUT_MS,
  );
});
