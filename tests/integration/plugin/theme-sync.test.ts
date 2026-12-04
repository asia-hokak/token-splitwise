import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApiClient, loadConfig, serverFetch } from "../../../src/opencode-plugin/src/config";
import { startThemeSync, themeReporter } from "../../../src/opencode-plugin/src/theme-sync";
import { BASE, type Json, TEST_TIMEOUT_MS, type User, call, must, newUser, poll } from "../../e2e/helpers";
import { envFor } from "./helpers";

const POLL_MS = 100;

describe.skipIf(!BASE)("the plugin's theme sync against the server", () => {
  let user: User;
  let configDir: string;
  let stop: (() => void) | undefined;
  let polls = 0;

  beforeAll(async () => {
    user = await newUser();
    configDir = mkdtempSync(join(tmpdir(), "ts-plugin-theme-"));
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
  });

  afterAll(() => rmSync(configDir, { recursive: true, force: true }));

  const chooseTheme = (name: string) => writeFileSync(join(configDir, "cli.json"), JSON.stringify({ theme: { name } }));
  const saved = async (): Promise<Json> => must(await call("GET", "/me/preferences", { session: user.session }), 200, "get preferences");
  const nextSave = (before: Json) => poll("a new save", saved, (p) => p.updated_at !== before.updated_at);
  const config = () => {
    const loaded = loadConfig({}, envFor(user));
    if (loaded.status !== "configured") throw new Error(loaded.reason);
    return loaded.config;
  };
  const start = (mode: "dark" | "light") => {
    const loaded = config();
    const client = createApiClient(loaded, serverFetch(loaded.apiBaseUrl, fetch));
    const env = { OPENCODE_CONFIG_DIR: configDir };
    const currentMode = () => {
      polls++;
      return mode;
    };
    stop = startThemeSync({ client, env, mode: currentMode, pollMs: POLL_MS });
  };

  test(
    "saves the theme named in cli.json and the mode, and GET /me/preferences returns them",
    async () => {
      const before = await saved();
      chooseTheme("tokyonight");
      start("dark");
      expect(await nextSave(before)).toMatchObject({ theme: "tokyonight", mode: "dark" });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "saves nothing while the theme is unchanged, and a new name after the next poll",
    async () => {
      chooseTheme("catppuccin");
      start("light");
      const first = await poll("catppuccin to be saved", saved, (p) => p.theme === "catppuccin" && p.mode === "light");
      const after = polls;
      await poll(
        "two more polls",
        () => polls,
        (n) => n >= after + 3,
      );
      expect((await saved()).updated_at).toBe(first.updated_at);

      chooseTheme("nord");
      expect(await nextSave(first)).toMatchObject({ theme: "nord", mode: "light" });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "saves a name outside the theme id pattern as null",
    async () => {
      const before = await saved();
      chooseTheme("Not A Theme!");
      start("dark");
      expect(await nextSave(before)).toMatchObject({ theme: null, mode: "dark" });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "the TUI saves source tui, and the desktop app's report of the same theme and mode is still sent and saved as source gui",
    async () => {
      chooseTheme("gruvbox");
      start("dark");
      const tui = await poll("gruvbox to be saved", saved, (p) => p.theme === "gruvbox");
      expect(tui).toMatchObject({ mode: "dark", source: "tui" });

      await themeReporter(config, fetch)({ theme: "gruvbox", mode: "dark" });
      expect(await saved()).toMatchObject({ theme: "gruvbox", mode: "dark", source: "gui" });
    },
    TEST_TIMEOUT_MS,
  );
});
