import { beforeAll, describe, expect, test } from "bun:test";
import {
  BASE,
  type Json,
  type Pair,
  PRICED_MODEL,
  TEST_TIMEOUT_MS,
  UNPRICED_MODEL,
  call,
  createMockProvider,
  createShare,
  friendsPair,
  getShare,
  lend,
  must,
  nano,
  sendShareRequest,
  usd,
} from "../../e2e/helpers";
import { modelRows, selectOptions, slash } from "./helpers";

const ASK_MODEL = "plugin-borrow-ask";
const DAY_MS = 86_400_000;

async function countered(): Promise<{ own: Pair; provider: Json; request: Json; counter: Json }> {
  const own = await friendsPair();
  const { provider } = await createMockProvider(own.lender, [PRICED_MODEL, UNPRICED_MODEL]);
  const asked = { models: [PRICED_MODEL, UNPRICED_MODEL], ends_at: new Date(Date.now() + 7 * DAY_MS).toISOString() };
  const request = must(await sendShareRequest(own.borrower, provider.id, asked), 201, "ask");
  const counter = { models: [PRICED_MODEL], ends_at: new Date(Date.now() + 3 * DAY_MS).toISOString(), usd_limit: usd(1_500_000_000n) };
  must(await call("POST", `/share-requests/${request.id}/counter`, { session: own.lender.session, body: counter }), 200, "counter");
  return { own, provider, request, counter };
}

async function outgoing(user: Pair["borrower"], id: string): Promise<Json> {
  const items = must(await call("GET", "/share-requests?direction=outgoing", { session: user.session }), 200, "list outgoing requests").items;
  return items.find((r: Json) => r.id === id);
}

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
    "the server takes a share request for a provider the borrower can already use",
    async () => {
      const own = await friendsPair();
      const { provider, share } = await lend(own, [PRICED_MODEL], { models: [PRICED_MODEL] });
      expect(share.status).toBe("active");

      const terms = { models: [PRICED_MODEL], ends_at: new Date(Date.now() + 7 * DAY_MS).toISOString(), usd_limit: usd(2_000_000_000n) };
      const request = must(await sendShareRequest(own.borrower, provider.id, terms), 201, "ask while a share is active");
      expect(request.status).toBe("pending");
      expect((await getShare(own.borrower, share.id)).status).toBe("active");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask for different terms on a usable share sends a request with its limits the lender sees, and the row then reads ready, requested",
    async () => {
      const own = await friendsPair();
      const { provider } = await lend(own, [PRICED_MODEL], { models: [PRICED_MODEL], request_limit: 40, max_output_tokens: 512 });

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "Ask for different terms", "All models", "7 days", "3", "Send request", "", true]);
      expect(selectOptions(tui.shown, "Shared with you").map((o) => o.footer)).toEqual(["ready, Ask"]);
      expect(tui.shown.find((s) => s.kind === "confirm")?.message).toEndWith("up to $3.00, at most 40 requests, at most 512 output tokens per request?");
      expect(tui.toasts.map((t) => t.title)).toEqual(["Request sent"]);

      const incoming = must(
        await call("GET", "/share-requests?direction=incoming&status=pending", { session: own.lender.session }),
        200,
        "list incoming requests",
      ).items;
      expect(incoming).toHaveLength(1);
      expect(incoming[0].requester.id).toBe(own.borrower.id);
      expect(incoming[0].terms).toMatchObject({ models: [PRICED_MODEL], request_limit: 40, max_output_tokens: 512 });
      expect(nano(incoming[0].terms.usd_limit)).toBe(3_000_000_000n);

      const again = await slash(own.borrower, "borrow", [provider.display_name, "Ask for different terms"]);
      expect(selectOptions(again.shown, "Shared with you").map((o) => o.footer)).toEqual(["ready, requested"]);
      expect(again.toasts.map((t) => t.message)).toEqual([`You already asked E2E ${own.lender.handle}. You will be notified of their decision.`]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "lists the shared provider as ready with its model named as /models shows it, and the unshared one as Ask",
    async () => {
      const tui = await slash(pair.borrower, "borrow", [shared.display_name, "How to use it"]);

      const footers = Object.fromEntries(selectOptions(tui.shown, "Shared with you").map((o) => [o.title, o.footer]));
      expect(footers).toEqual({ [shared.display_name]: "ready, Ask", [unshared.display_name]: "Ask" });
      const ready = tui.shown.at(-1);
      expect(ready?.kind).toBe("alert");
      expect(ready?.title).toBe(`${shared.display_name} is ready to use`);
      expect(ready?.message).toContain(`Pick it from the model list:\n  ${PRICED_MODEL} · ${pair.lender.handle}'s ${shared.display_name}\n`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "lists two usable shares of one provider as two rows, newest first, each with its own USD left and end, and How to use it names the picked share's model apart by its end",
    async () => {
      const own = await friendsPair();
      const { provider, share: first } = await lend(own, [PRICED_MODEL], { models: [PRICED_MODEL] });
      const second = await createShare(own.lender, provider.id, own.borrower, {
        models: [PRICED_MODEL],
        ends_at: new Date(Date.now() + 7 * DAY_MS).toISOString(),
        usd_limit: usd(2_000_000_000n),
      });
      const until = (share: Json) => `until ${new Date(share.terms.ends_at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "How to use it"]);

      expect(selectOptions(tui.shown, "Shared with you").map((o) => [o.title, o.description?.split(" · ").slice(1, 3), o.footer])).toEqual([
        [provider.display_name, ["$2.00 left", until(second)], "ready, Ask"],
        [provider.display_name, ["no USD cap", until(first)], "ready, Ask"],
      ]);
      expect(tui.shown.at(-1)?.message).toContain(
        `\n  ${PRICED_MODEL} · ${own.lender.handle}'s ${provider.display_name} · ${until(second)}\n`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask lists a model with no display name by its id alone, and with a USD limit creates a pending request the lender sees with the same terms",
    async () => {
      const asked = Date.now();
      const tui = await slash(pair.borrower, "borrow", [unshared.display_name, "All models", "7 days", "2.50", "Send request", "", true]);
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

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "All models", "7 days", "", "Send request", "", true]);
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

  test(
    "Accept on a counter-offer creates an active share with the counter terms",
    async () => {
      const { own, provider, request, counter } = await countered();

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "Accept", true]);
      expect(tui.shown.find((s) => s.kind === "confirm")?.title).toBe(`Accept E2E ${own.lender.handle}'s counter-offer for ${provider.display_name}?`);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Counter-offer accepted"]);
      expect(tui.shown.at(-1)?.title).toBe(`${provider.display_name} is ready to use`);

      const decided = await outgoing(own.borrower, request.id);
      expect(decided.status).toBe("accepted");
      const share = await getShare(own.borrower, decided.share_id);
      expect(share.status).toBe("active");
      expect(share.approval_mode).toBe("auto");
      expect(share.terms.models).toEqual(counter.models);
      expect(Date.parse(share.terms.ends_at)).toBe(Date.parse(counter.ends_at));
      expect(nano(share.terms.usd_limit)).toBe(1_500_000_000n);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Decline on a counter-offer closes the request without a share",
    async () => {
      const { own, provider, request } = await countered();

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "Decline", "Decline counter-offer"]);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Counter-offer declined"]);

      const decided = await outgoing(own.borrower, request.id);
      expect(decided.status).toBe("declined");
      expect(decided.share_id).toBeUndefined();
      const again = await slash(own.borrower, "borrow", [undefined]);
      expect(selectOptions(again.shown, "Shared with you").map((o) => o.footer)).toEqual(["Ask"]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask with a message sends it to the lender",
    async () => {
      const own = await friendsPair();
      const { provider } = await createMockProvider(own.lender, [PRICED_MODEL]);

      await slash(own.borrower, "borrow", [provider.display_name, "All models", "1 day", "", "Send request", "  For the Friday demo  ", true]);

      const incoming = must(
        await call("GET", "/share-requests?direction=incoming&status=pending", { session: own.lender.session }),
        200,
        "list incoming requests",
      ).items;
      expect(incoming.map((r: Json) => r.message)).toEqual(["For the Friday demo"]);
    },
    TEST_TIMEOUT_MS,
  );
  test(
    "Ask with Advanced terms creates a request the lender sees with that start, request limit and output cap",
    async () => {
      const own = await friendsPair();
      const { provider } = await createMockProvider(own.lender, [PRICED_MODEL]);
      const start = Math.floor((Date.now() + 2 * DAY_MS) / 60_000) * 60_000;
      const typed = new Date(start).toISOString().slice(0, 16).replace("T", " ");

      const tui = await slash(own.borrower, "borrow", [
        provider.display_name,
        "All models",
        "7 days",
        "",
        "Advanced: start time, request limit, output cap",
        typed,
        "100",
        "2000",
        "",
        true,
      ]);
      expect(tui.toasts.map((t) => t.title)).toEqual(["Request sent"]);

      const incoming = must(
        await call("GET", "/share-requests?direction=incoming&status=pending", { session: own.lender.session }),
        200,
        "list incoming requests",
      ).items;
      expect(incoming).toHaveLength(1);
      const { terms } = incoming[0];
      expect(Date.parse(terms.starts_at)).toBe(start);
      expect(Date.parse(terms.ends_at)).toBe(start + 7 * DAY_MS);
      expect(terms.request_limit).toBe(100);
      expect(terms.max_output_tokens).toBe(2000);
      expect(terms.usd_limit).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Ask on an ask share with a request limit and output cap, sent without Advanced, asks for those limits",
    async () => {
      const own = await friendsPair();
      const { provider } = await createMockProvider(own.lender, [PRICED_MODEL]);
      const terms = { models: [PRICED_MODEL], ends_at: new Date(Date.now() + 7 * DAY_MS).toISOString(), request_limit: 40, max_output_tokens: 512 };
      await createShare(own.lender, provider.id, own.borrower, terms, "ask");

      const tui = await slash(own.borrower, "borrow", [provider.display_name, "All models", "7 days", "", "Send request", "", true]);
      expect(tui.shown.find((s) => s.kind === "confirm")?.message).toEndWith("at most 40 requests, at most 512 output tokens per request?");
      expect(tui.toasts.map((t) => t.title)).toEqual(["Request sent"]);

      const incoming = must(
        await call("GET", "/share-requests?direction=incoming&status=pending", { session: own.lender.session }),
        200,
        "list incoming requests",
      ).items;
      expect(incoming).toHaveLength(1);
      expect(incoming[0].terms).toMatchObject({ models: [PRICED_MODEL], request_limit: 40, max_output_tokens: 512 });
    },
    TEST_TIMEOUT_MS,
  );
});
