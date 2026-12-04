import { describe, expect, test } from "bun:test";
import { BASE, TEST_TIMEOUT_MS, type Json, type User, call, expectRejected, must, newUser, once } from "./helpers";

const NONE = { theme: null, mode: null, source: null, updated_at: null };

const getPrefs = async (user: User) => must(await call("GET", "/me/preferences", { session: user.session }), 200, "get preferences");
const putPrefs = (user: User, body: Json) => call("PUT", "/me/preferences", { session: user.session, body });

describe.skipIf(!BASE)("GET and PUT /me/preferences", () => {
  test(
    "a user who never saved preferences gets theme, mode, source and updated_at null",
    async () => {
      expect(await getPrefs(await newUser())).toEqual(NONE);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a PUT is returned and read back as saved, with updated_at set; a PUT of nulls clears both fields",
    async () => {
      const user = await newUser();
      const saved = must(await putPrefs(user, { theme: "catppuccin", mode: "dark" }), 200, "save preferences");
      expect(saved).toMatchObject({ theme: "catppuccin", mode: "dark", source: null });
      expect(Number.isNaN(Date.parse(saved.updated_at))).toBe(false);
      expect(await getPrefs(user)).toEqual(saved);

      const cleared = must(await putPrefs(user, { theme: null, mode: null }), 200, "clear preferences");
      expect(cleared).toMatchObject({ theme: null, mode: null });
      expect(cleared.updated_at).not.toBeNull();
      expect(await getPrefs(user)).toEqual(cleared);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a source of tui or gui is read back as saved; a later PUT with source null or absent stores null",
    async () => {
      const user = await newUser();
      for (const [body, source] of [
        [{ theme: "nord", mode: "dark", source: "tui" }, "tui"],
        [{ theme: "nord", mode: "dark", source: "gui" }, "gui"],
        [{ theme: "nord", mode: "dark", source: null }, null],
        [{ theme: "nord", mode: "dark", source: "tui" }, "tui"],
        [{ theme: "nord", mode: "dark" }, null],
      ] as const) {
        expect(must(await putPrefs(user, body), 200, "save preferences")).toMatchObject({ source });
        expect((await getPrefs(user)).source).toBe(source);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a well-formed theme id the server has never heard of is stored as given",
    async () => {
      const user = await newUser();
      const saved = must(await putPrefs(user, { theme: "e2e-unknown-theme-9", mode: "light" }), 200, "save an unknown theme");
      expect(saved).toMatchObject({ theme: "e2e-unknown-theme-9", mode: "light" });
      expect((await getPrefs(user)).theme).toBe("e2e-unknown-theme-9");
    },
    TEST_TIMEOUT_MS,
  );

  const invalid: [string, Json, string | undefined][] = [
    ["a theme starting with -", { theme: "-dark", mode: "dark" }, "theme"],
    ["an uppercase theme", { theme: "Catppuccin", mode: "dark" }, "theme"],
    ["a 33-character theme", { theme: "a".repeat(33), mode: "dark" }, "theme"],
    ["mode system", { theme: "catppuccin", mode: "system" }, "mode"],
    ["no theme", { mode: "dark" }, "theme"],
    ["no mode", { theme: "catppuccin" }, "mode"],
    ["source web", { theme: "catppuccin", mode: "dark", source: "web" }, "source"],
    ["an uppercase source", { theme: "catppuccin", mode: "dark", source: "TUI" }, "source"],
    ["a numeric source", { theme: "catppuccin", mode: "dark", source: 1 }, "source"],
    ["an unknown property", { theme: "catppuccin", mode: "dark", font: "mono" }, undefined],
  ];

  const saved = once(async () => {
    const user = await newUser();
    return { user, before: must(await putPrefs(user, { theme: "tokyonight", mode: "light" }), 200, "save preferences") };
  });

  test.each(invalid)(
    "%s is 400 validation_failed, keyed by that field where one is named, and the saved preferences stay as they were",
    async (_label, body, field) => {
      const { user, before } = await saved();
      const res = await putPrefs(user, body);
      expectRejected(res, 400, "validation_failed");
      if (field) expect(res.body.error.fields?.[field]).toBeString();
      expect(await getPrefs(user)).toEqual(before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "GET and PUT without a session are 401",
    async () => {
      expect((await call("GET", "/me/preferences")).status).toBe(401);
      expect((await call("PUT", "/me/preferences", { body: { theme: null, mode: null } })).status).toBe(401);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "another user's GET does not see a saved theme: it still reads null",
    async () => {
      const [a, b] = [await newUser(), await newUser()];
      must(await putPrefs(a, { theme: "gruvbox", mode: "dark" }), 200, "A saves preferences");
      expect(await getPrefs(b)).toEqual(NONE);
    },
    TEST_TIMEOUT_MS,
  );
});
