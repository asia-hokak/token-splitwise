import { describe, expect, test } from "bun:test";
import { SESSION_COOKIE, randomHex, within } from "../../e2e/helpers";
import {
  API,
  ApiError,
  BASE,
  ORIGIN,
  TEST_TIMEOUT_MS,
  bearer,
  createClient,
  register,
  rejected,
  step,
  streamEvents,
  unwrap,
  wire,
} from "./helpers";

describe.skipIf(!BASE)("bearer client", () => {
  test(
    "registers, reads itself and manages api keys through typed calls; secrets are never listed",
    async () => {
      const me = await register();
      const user = await step("get me", me.client.GET("/me"));
      expect(user.id).toBe(me.id);
      expect(user.handle).toBe(me.handle);

      const created = await step("create api key", me.client.POST("/me/api-keys", { body: { name: "sdk key" } }));
      expect(created.secret).toStartWith("tsk_");
      const listed = await step("list api keys", me.client.GET("/me/api-keys", { params: { query: { limit: 100 } } }));
      expect(listed.items.map((k) => k.id)).toEqual([created.id]);
      expect(listed.items[0]).not.toHaveProperty("secret");
      expect(JSON.stringify(listed)).not.toContain(created.secret);

      const [registration, ...authenticated] = me.wire.sent;
      expect(registration?.authorization).toBeNull();
      expect(authenticated.length).toBe(3);
      for (const sent of [registration, ...authenticated]) expect(sent?.cookie).toBeNull();
      for (const sent of authenticated) expect(sent.authorization).toBe(`Bearer ${me.token}`);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a real 404 becomes an ApiError carrying the envelope's code and message",
    async () => {
      const me = await register();
      const { error, envelope } = await rejected(
        me.client.DELETE("/me/api-keys/{keyId}", { params: { path: { keyId: `missing_${randomHex()}` } } }),
      );
      expect(error.status).toBe(404);
      expect(error.code).not.toBe("http_404");
      expect(envelope).toMatchObject({ error: { code: error.code, message: error.message } });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a real 400 becomes an ApiError carrying the envelope's per-field messages",
    async () => {
      const me = await register();
      const { error, envelope } = await rejected(me.client.POST("/me/api-keys", { body: { name: "" } }));
      expect(error.status).toBe(400);
      expect(error.code).not.toBe("http_400");
      expect(Object.keys(error.fields).length).toBeGreaterThan(0);
      expect(envelope).toMatchObject({ error: { code: error.code, message: error.message, fields: { ...error.fields } } });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a missing or unknown session is a 401 ApiError from the envelope",
    async () => {
      for (const client of [bearer(`sdk-invalid-${crypto.randomUUID()}`), createClient({ baseUrl: API })]) {
        const { error, envelope } = await rejected(client.GET("/me"));
        expect(error.status).toBe(401);
        expect(error.code).not.toBe("http_401");
        expect(envelope).toMatchObject({ error: { code: error.code, message: error.message } });
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "streamEvents throws a 401 ApiError instead of reconnecting with a rejected session",
    async () => {
      const controller = new AbortController();
      const stream = streamEvents({
        baseUrl: API,
        auth: { type: "bearer", getToken: () => `sdk-invalid-${crypto.randomUUID()}` },
        signal: controller.signal,
      });
      try {
        const error = await within(
          stream.next().then(
            () => undefined,
            (e: unknown) => e,
          ),
          10_000,
          "streamEvents to reject",
        );
        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ status: 401 });
      } finally {
        controller.abort();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe.skipIf(!BASE)("cookie client", () => {
  test(
    "with the allowed Origin a cookie session changes state; without it the SDK surfaces a 403 ApiError",
    async () => {
      const browser = wire({ origin: ORIGIN });
      const client = createClient({ baseUrl: API, auth: { type: "cookie" }, fetch: browser.fetch });
      const handle = `sdk_${randomHex()}`;
      const session = await step(
        "register in cookie mode",
        client.POST("/auth/register", {
          body: { handle, display_name: `SDK ${handle}`, password: `pw-${crypto.randomUUID()}`, session_mode: "cookie" },
        }),
      );
      expect(session).not.toHaveProperty("token");
      expect(browser.jar.cookie).toStartWith(`${SESSION_COOKIE}=`);

      expect((await step("get me by cookie", client.GET("/me"))).handle).toBe(handle);
      const created = await step("create api key by cookie", client.POST("/me/api-keys", { body: { name: "with origin" } }));

      const noOrigin = wire({ jar: browser.jar });
      const crossSite = createClient({ baseUrl: API, auth: { type: "cookie" }, fetch: noOrigin.fetch });
      const { error, envelope } = await rejected(crossSite.POST("/me/api-keys", { body: { name: "without origin" } }));
      expect(error.status).toBe(403);
      expect(envelope).toMatchObject({ error: { code: error.code, message: error.message } });

      const keys = await unwrap(client.GET("/me/api-keys", { params: { query: { limit: 100 } } }));
      expect(keys.items.map((k) => k.id)).toEqual([created.id]);

      for (const sent of [...browser.sent, ...noOrigin.sent]) {
        expect(sent.authorization).toBeNull();
        expect(sent.cookie).toBeNull();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
