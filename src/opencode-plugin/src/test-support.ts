import { expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settingsPath } from './settings-file'
import type { SelectOption, TuiContext, Ui } from './tui'

// Synthetic placeholders, not credentials.
export const SESSION = 'test-session-placeholder'
export const KEY = 'tsk_test_0123456789abcdef'
export const ENV = {
  TOKEN_SPLITWISE_URL: 'https://splitwise.test/',
  TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
}

const dataHomes: string[] = []

/** Tests must never read or write the real ~/.local/share. */
export function tempDataHome() {
  const home = mkdtempSync(join(tmpdir(), 'ts-plugin-settings-'))
  dataHomes.push(home)
  const env = { XDG_DATA_HOME: home }
  const path = settingsPath(env) ?? ''
  expect(path.startsWith(`${home}/`)).toBe(true)
  return { env, path }
}

export function removeDataHomes() {
  for (const home of dataHomes.splice(0)) rmSync(home, { recursive: true })
}

type Toast = Parameters<Ui['toast']['show']>[0]

interface Shown {
  readonly kind: 'alert' | 'confirm' | 'prompt' | 'select'
  readonly title: string
  readonly message?: string
  readonly options?: readonly SelectOption<unknown>[]
  readonly current?: unknown
  readonly value?: string
  readonly description?: string
  readonly danger?: true
}

export interface OpenCodeLists {
  readonly credentials?: unknown[]
  readonly providers?: unknown[]
  readonly models?: unknown[]
}

/**
 * Answers dialogs in order: a select picks the option with that title (undefined cancels),
 * a prompt returns the string, a confirm returns the boolean.
 */
export function fakeContext(
  answers: (string | boolean | undefined)[] = [],
  rpcAnswer: () => Promise<unknown> = async () => ({}),
  opencode: OpenCodeLists = {}
) {
  const shown: Shown[] = []
  const toasts: Toast[] = []
  const stored = new Map<string, object>()
  const next = (kind: Shown['kind']) => {
    if (answers.length === 0) throw new Error(`unexpected ${kind} dialog`)
    return answers.shift()
  }
  const ui: Ui = {
    dialog: {
      set: () => {},
      alert: async ({ title, message }) => {
        shown.push({ kind: 'alert', title, message })
      },
      confirm: async ({ title, message, danger }) => {
        shown.push({
          kind: 'confirm',
          title,
          message,
          ...(danger === true && { danger }),
        })
        return next('confirm') as boolean | undefined
      },
      prompt: async ({ title, value, description }) => {
        shown.push({
          kind: 'prompt',
          title,
          ...(description !== undefined && { description }),
          ...(value !== undefined && { value }),
        })
        return next('prompt') as string | undefined
      },
      select: async <Value>({
        title,
        options,
        current,
      }: {
        title: string
        options: readonly SelectOption<Value>[]
        current?: Value
      }) => {
        shown.push({
          kind: 'select',
          title,
          options,
          ...(current !== undefined && { current }),
        })
        const answer = next('select')
        if (answer === undefined) return undefined
        const option = options.find((candidate) => candidate.title === answer)
        if (!option) throw new Error(`no option titled ${String(answer)}`)
        if (option.disabled === true)
          throw new Error(`option ${String(answer)} is disabled`)
        return option.value
      },
    },
    toast: { show: (toast) => void toasts.push(toast) },
  }
  const ctx: TuiContext = {
    options: {},
    ui,
    themeMode: 'dark',
    keymap: { layer: () => {} },
    storage: {
      store: <Value extends object>(
        key: string,
        { initial }: { readonly initial: Value }
      ) => {
        // Each key is stored with one Value type only.
        const value = (stored.get(key) ?? structuredClone(initial)) as Value
        stored.set(key, value)
        return [value, async (mutate: (draft: Value) => void) => mutate(value)]
      },
    },
    client: {
      config: { get: async () => [] },
      credential: { list: async () => opencode.credentials ?? [] },
      provider: {
        list: async () => ({ location: {}, data: opencode.providers ?? [] }),
      },
      model: {
        list: async () => ({ location: {}, data: opencode.models ?? [] }),
      },
      rpc: () => ({ reload: async () => rpcAnswer() }),
    },
    data: {
      on: () => () => {},
      location: { agent: { list: () => [] }, model: { list: () => [] } },
    },
  }
  return { ctx, shown, toasts, stored }
}

export function stubFetch(
  respond: (request: Request) => Response | Promise<Response>
) {
  const requests: Request[] = []
  // Bun's `typeof fetch` also requires `preconnect`, which the plugin never calls.
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(request)
    return respond(request)
  }) as unknown as typeof fetch
  return { fetchImpl, requests }
}

export function onePerPage(
  request: Request,
  items: readonly unknown[]
): Response {
  const at = Number(new URL(request.url).searchParams.get('cursor') ?? 0)
  return Response.json({
    items: items.slice(at, at + 1),
    next_cursor: at + 1 < items.length ? String(at + 1) : null,
  })
}

export async function waitFor(condition: () => boolean) {
  for (let tries = 0; tries < 1000 && !condition(); tries++) await Bun.sleep(2)
  expect(condition()).toBe(true)
}

export function posts(requests: Request[]): Request[] {
  return requests.filter((request) => request.method === 'POST')
}

// OSC 52 (writes the clipboard), clear screen, a C1 CSI and a right-to-left override.
export const HOSTILE = '\u001b]52;c;aGk=\u0007\u001b[2J\u009b2J\u202e'

// JSON values a server could send where the contract says a number.
export const NOT_NUMBERS: readonly unknown[] = [
  HOSTILE,
  'NaN',
  '7',
  null,
  {},
  [7],
  true,
]

/** The server's text is shown, without its control or bidi characters. */
export function expectNeutralised(text: string | undefined) {
  expect(text).toContain('aGk=')
  expect(text?.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}]/u)
}

export const LONGEST_NAME =
  'Alexandra Northwood-Lindqvist, Platform Engineering Team Lead EU'

// OpenCode 2.4.1 cuts a select row's title at about 60 columns.
export function columnsThrough(text: string, fact: string): number {
  const at = text.indexOf(fact)
  return at === -1
    ? Number.POSITIVE_INFINITY
    : Bun.stringWidth(text.slice(0, at + fact.length))
}
