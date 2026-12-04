import { expect } from "bun:test";
import {
  type CatalogModel,
  type ConfigEntry,
  type ModelRef,
  type SelectOption,
  type SlashCommand,
  type TuiContext,
  type TuiEvents,
  type Ui,
  setupCommands,
} from "../../../src/opencode-plugin/src/tui";

// No import from tests/e2e/helpers.ts, which sends chat: lend-subscription.test.ts creates
// subscription providers with these helpers (tests/guards/no-real-upstream.test.ts).
const BASE = process.env.TS_E2E_BASE_URL?.replace(/\/+$/, "");
type User = { session: { bearer: string } };

async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export type Answer = string | boolean | undefined;
export type Toast = Parameters<Ui["toast"]["show"]>[0];
export type Shown = { kind: "alert" | "confirm" | "prompt" | "select"; title: string; message?: string; options?: SelectOption<unknown>[] };
export type OpenCodeLists = { credentials?: unknown[]; providers?: unknown[]; models?: unknown[] };
export type Scripted = {
  config?: ConfigEntry[];
  models?: CatalogModel[];
  agents?: { id: string; model?: ModelRef }[];
  opencode?: OpenCodeLists;
};

const COMMAND_TIMEOUT_MS = 30_000;

export function envFor(user: User) {
  return { TOKEN_SPLITWISE_URL: BASE, TOKEN_SPLITWISE_SESSION_TOKEN: user.session.bearer };
}

// A select answer is an option title; a prompt a string; a confirm a boolean.
export function scriptedTui(answers: Answer[] = [], scripted: Scripted = {}) {
  const handlers = new Map<keyof TuiEvents, Set<(event: never) => void>>();
  const shown: Shown[] = [];
  const toasts: Toast[] = [];
  const stored = new Map<string, object>();
  let commands: readonly SlashCommand[] = [];
  let scriptError: Error | undefined;

  const next = (kind: Shown["kind"], title: string): Answer => {
    if (answers.length === 0) throw (scriptError = new Error(`unexpected ${kind} "${title}": no answer left`));
    return answers.shift();
  };
  const ui: Ui = {
    dialog: {
      set: () => {},
      alert: async ({ title, message }) => void shown.push({ kind: "alert", title, message }),
      confirm: async ({ title, message }) => {
        shown.push({ kind: "confirm", title, message });
        return next("confirm", title) as boolean | undefined;
      },
      prompt: async ({ title }) => {
        shown.push({ kind: "prompt", title });
        return next("prompt", title) as string | undefined;
      },
      select: async ({ title, options }) => {
        shown.push({ kind: "select", title, options: [...options] });
        const answer = next("select", title);
        if (answer === undefined) return undefined;
        const option = options.find((o) => o.title === answer);
        if (!option)
          throw (scriptError = new Error(`"${title}" has no option "${answer}"; options: ${options.map((o) => o.title).join(" | ")}`));
        if (option.disabled) throw (scriptError = new Error(`"${title}": option "${answer}" is disabled`));
        return option.value;
      },
    },
    toast: { show: (toast) => void toasts.push(toast) },
  };
  const ctx: TuiContext = {
    options: {},
    ui,
    themeMode: "dark",
    keymap: { layer: (factory) => void (commands = factory().commands) },
    storage: {
      store: <Value extends object>(key: string, { initial }: { initial: Value }) => {
        const value = (stored.get(key) ?? structuredClone(initial)) as Value;
        stored.set(key, value);
        return [value, async (mutate: (draft: Value) => void) => mutate(value)] as const;
      },
    },
    client: {
      config: { get: async () => scripted.config ?? [] },
      credential: { list: async () => scripted.opencode?.credentials ?? [] },
      provider: { list: async () => ({ location: {}, data: scripted.opencode?.providers ?? [] }) },
      model: { list: async () => ({ location: {}, data: scripted.opencode?.models ?? [] }) },
      rpc: () => ({ reload: async () => undefined }),
    },
    data: {
      on: (type, handler) => {
        const set = handlers.get(type) ?? new Set();
        handlers.set(type, set.add(handler));
        return () => void set.delete(handler);
      },
      location: { agent: { list: () => scripted.agents }, model: { list: () => scripted.models } },
    },
  };
  const emit = <Type extends keyof TuiEvents>(type: Type, event: TuiEvents[Type]) => {
    for (const handler of handlers.get(type) ?? []) (handler as (event: TuiEvents[Type]) => void)(event);
  };
  return {
    ctx,
    shown,
    toasts,
    stored,
    commands: () => commands,
    scriptError: () => scriptError,
    answersLeft: () => answers.length,
    emit,
  };
}

export function selectOptions(shown: Shown[], title: string): SelectOption<unknown>[] {
  const dialog = shown.find((s) => s.kind === "select" && s.title === title);
  if (!dialog?.options) throw new Error(`no select titled "${title}"; shown: ${shown.map((s) => s.title).join(" | ")}`);
  return dialog.options;
}

// Runs a slash command the way OpenCode does, and fails on any error toast or unused answer.
export async function slash(user: User, name: string, answers: Answer[], scripted: Scripted = {}) {
  const tui = scriptedTui(answers, scripted);
  setupCommands(tui.ctx, envFor(user), fetch, async () => undefined);
  const command = tui.commands().find((c) => c.slash.name === name);
  if (!command) throw new Error(`no /${name} command registered`);
  await within(command.run(), COMMAND_TIMEOUT_MS, `/${name}`);
  const error = tui.scriptError();
  if (error) throw error;
  expect(tui.toasts.filter((t) => t.variant === "error")).toEqual([]);
  expect(tui.answersLeft()).toBe(0);
  return tui;
}

export function modelRows(shown: Shown[]) {
  const picker = shown.find((s) => s.kind === "select" && s.options?.[0]?.title === "All models");
  if (!picker?.options) throw new Error(`no model picker; shown: ${shown.map((s) => s.title).join(" | ")}`);
  return picker.options.slice(1).map(({ title, description }) => ({ title, description }));
}
