import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_PROMPT_LENGTH } from './constants'
import { waitFor } from './test-support'

const CODE = readFileSync(join(import.meta.dir, 'gui.cjs'), 'utf8')
// Stands in for the Command registry token of @opencode/plugin/gui.
const COMMAND = { id: 'command' }

interface Plugin {
  setup(ctx: unknown): (() => void) | undefined
}

class FakeObserver {
  static last: FakeObserver | undefined
  observed: unknown
  disconnected = false
  constructor(readonly fire: () => void) {
    FakeObserver.last = this
  }
  observe(target: unknown, options: unknown) {
    this.observed = { target, options }
  }
  disconnect() {
    this.disconnected = true
  }
}

/** Evaluates gui.cjs as OpenCode's host does, with these window globals. */
function load({
  storage = new Map<string, string>(),
  localStorage = { getItem: (key: string) => storage.get(key) ?? null },
  observer = FakeObserver as unknown,
  sdk = { Command: COMMAND } as unknown,
  solid = undefined as unknown,
}: {
  storage?: Map<string, string>
  localStorage?: unknown
  observer?: unknown
  sdk?: unknown
  solid?: unknown
} = {}) {
  const module = { exports: {} as Plugin }
  const documentElement = { dataset: {} }
  const createElement = (tag: string) => ({ tag, style: {}, textContent: '' })
  const interval: { tick?: () => void; ms?: number; cleared: boolean } = {
    cleared: false,
  }
  const setInterval = (tick: () => void, ms: number) => {
    Object.assign(interval, { tick, ms })
    return 1
  }
  const clearInterval = (id: unknown) => {
    if (id === 1) interval.cleared = true
  }
  // The toasts' 5 s reconnect wait passes at once; any other timeout waits for the test to run it.
  const timeouts: { run: () => void; ms: number }[] = []
  const setTimeout = (run: () => void, ms: number) =>
    ms === 5_000 ? globalThis.setTimeout(run, 1) : timeouts.push({ run, ms })
  new Function(
    'require',
    'module',
    'exports',
    'document',
    'localStorage',
    'MutationObserver',
    'setInterval',
    'clearInterval',
    'setTimeout',
    CODE
  )(
    (name: string) => {
      if (name === '@opencode/plugin/gui') return sdk
      if (name === 'solid-js' && solid !== undefined) return solid
      throw new Error(`the host does not share ${name}`)
    },
    module,
    module.exports,
    { documentElement, createElement },
    localStorage,
    observer,
    setInterval,
    clearInterval,
    setTimeout
  )
  return { plugin: module.exports, documentElement, interval, timeouts }
}

function fakeContext(answer: () => Promise<unknown> = async () => ({})) {
  const calls: unknown[] = []
  const definitions: unknown[] = []
  let mode = 'dark'
  const ctx = {
    appearance: { mode: () => mode },
    client: {
      rpc: (definition: unknown) => {
        definitions.push(definition)
        return {
          theme: (body: unknown) => {
            calls.push(body)
            return answer()
          },
        }
      },
    },
  }
  return { ctx, calls, definitions, setMode: (next: string) => (mode = next) }
}

describe('gui.cjs', () => {
  test('reports the saved theme and the mode to the server half at setup', () => {
    const storage = new Map([['opencode-theme-id', 'nord']])
    const { plugin, documentElement } = load({ storage })
    const { ctx, calls, definitions } = fakeContext()

    const cleanup = plugin.setup(ctx)

    expect(calls).toEqual([{ theme: 'nord', mode: 'dark' }])
    expect(definitions[0]).toMatchObject({ id: 'token-splitwise' })
    expect(FakeObserver.last?.observed).toEqual({
      target: documentElement,
      options: {
        attributes: true,
        attributeFilter: ['data-theme', 'data-color-scheme'],
      },
    })
    cleanup?.()
    expect(FakeObserver.last?.disconnected).toBe(true)
  })

  test('resends the same value every 30 s, so the server half can retry a failed PUT', () => {
    const { plugin, interval } = load()
    const { ctx, calls } = fakeContext()
    const cleanup = plugin.setup(ctx)

    expect(interval.ms).toBe(30_000)
    interval.tick?.()
    interval.tick?.()

    expect(calls).toEqual([
      { theme: 'oc-2', mode: 'dark' },
      { theme: 'oc-2', mode: 'dark' },
      { theme: 'oc-2', mode: 'dark' },
    ])
    cleanup?.()
    expect(interval.cleared).toBe(true)
  })

  test('without a MutationObserver the resend still reports a change', () => {
    const storage = new Map([['opencode-theme-id', 'nord']])
    const { plugin, interval } = load({ storage, observer: undefined })
    const { ctx, calls } = fakeContext()
    plugin.setup(ctx)

    storage.set('opencode-theme-id', 'dracula')
    interval.tick?.()

    expect(calls).toEqual([
      { theme: 'nord', mode: 'dark' },
      { theme: 'dracula', mode: 'dark' },
    ])
  })

  test("reports OpenCode's default oc-2 while no theme is saved", () => {
    const { ctx, calls } = fakeContext()
    load().plugin.setup(ctx)
    expect(calls).toEqual([{ theme: 'oc-2', mode: 'dark' }])
  })

  test('does not report a preview, which changes data-theme but not the saved id', () => {
    const storage = new Map([['opencode-theme-id', 'nord']])
    const { plugin, documentElement } = load({ storage })
    const { ctx, calls } = fakeContext()
    plugin.setup(ctx)

    Object.assign(documentElement.dataset, { theme: 'dracula' })
    FakeObserver.last?.fire()

    expect(calls).toEqual([{ theme: 'nord', mode: 'dark' }])
  })

  test('reports a saved theme or mode change once', () => {
    const storage = new Map([['opencode-theme-id', 'nord']])
    const { plugin } = load({ storage })
    const { ctx, calls, setMode } = fakeContext()
    plugin.setup(ctx)

    storage.set('opencode-theme-id', 'dracula')
    FakeObserver.last?.fire()
    FakeObserver.last?.fire()
    setMode('light')
    FakeObserver.last?.fire()

    expect(calls).toEqual([
      { theme: 'nord', mode: 'dark' },
      { theme: 'dracula', mode: 'dark' },
      { theme: 'dracula', mode: 'light' },
    ])
  })

  test('sends the same value again after the RPC failed', async () => {
    const { plugin } = load()
    let fail = true
    const { ctx, calls } = fakeContext(async () => {
      if (fail) throw new Error('rpc.unavailable')
      return {}
    })
    plugin.setup(ctx)
    await Bun.sleep(0)
    fail = false

    FakeObserver.last?.fire()
    await Bun.sleep(0)
    FakeObserver.last?.fire()

    expect(calls).toHaveLength(2)
  })

  test('retries a failed first report after 2 s rather than at the 30 s resend', async () => {
    const { plugin, timeouts } = load()
    let fail = true
    const { ctx, calls } = fakeContext(async () => {
      if (fail) throw new Error('rpc.unavailable')
      return {}
    })
    plugin.setup(ctx)
    await Bun.sleep(0)
    fail = false

    expect(timeouts.map(({ ms }) => ms)).toEqual([2_000])
    timeouts[0]?.run()

    expect(calls).toEqual([
      { theme: 'oc-2', mode: 'dark' },
      { theme: 'oc-2', mode: 'dark' },
    ])
  })

  test('sends a first report that went through only once, also after 2 s', async () => {
    const { plugin, timeouts } = load()
    const { ctx, calls } = fakeContext()
    plugin.setup(ctx)
    await Bun.sleep(0)

    timeouts.forEach(({ run }) => run())

    expect(calls).toHaveLength(1)
  })

  test.each([
    ['there is no localStorage', { localStorage: undefined }],
    [
      'localStorage throws',
      {
        localStorage: {
          getItem: () => {
            throw new Error('SecurityError')
          },
        },
      },
    ],
    ['there is no MutationObserver', { observer: undefined }],
  ])('never throws into the host when %s', (_name, globals) => {
    const { ctx } = fakeContext()
    const { plugin } = load(globals)
    expect(() => plugin.setup(ctx)).not.toThrow()
  })

  test.each([
    ['there is no client', {}],
    ['there is no RPC', { client: {} }],
    ['there is no appearance', { client: fakeContext().ctx.client }],
  ])('never throws into the host when %s', (_name, ctx) => {
    const { plugin } = load()
    expect(() => {
      plugin.setup(ctx)
      FakeObserver.last?.fire()
    }).not.toThrow()
  })
})

const CONNECTED = { type: 'server.connected', data: {} }
const EVENT = 'rpc.token-splitwise.toast'

interface Toast {
  seq: number
  title: string
  message: string
  variant: 'info' | 'warning'
  notify?: string
}

const toast = (seq: number, extra: Partial<Toast> = {}): Toast => ({
  seq,
  title: `Title ${seq}`,
  message: `Body ${seq}`,
  variant: 'info',
  ...extra,
})

/** An event stream per subscribe: `push` feeds the open one, `drop` fails it as a server restart does. */
function fakeWindow(pull: (input: unknown) => Promise<unknown>) {
  const shown: unknown[] = []
  const notified: unknown[] = []
  const pulls: unknown[] = []
  const subscriptions: { types: unknown; signal: AbortSignal }[] = []
  let push: (event: unknown) => void = () => {}
  let drop: () => void = () => {}
  const ctx = {
    appearance: { mode: () => 'dark' },
    toast: { show: (options: unknown) => void shown.push(options) },
    attention: {
      notify: async (options: unknown) => {
        notified.push(options)
        return { notification: true, sound: true }
      },
    },
    client: {
      rpc: () => ({
        theme: async () => ({}),
        toasts: (input: unknown) => {
          pulls.push(input)
          return pull(input)
        },
      }),
      event: {
        subscribe: (options: { types: unknown; signal: AbortSignal }) => {
          subscriptions.push(options)
          return (async function* () {
            const queue: unknown[] = [CONNECTED]
            let wake = () => {}
            let failed = false
            push = (event) => {
              queue.push(event)
              wake()
            }
            drop = () => {
              failed = true
              wake()
            }
            while (!options.signal.aborted) {
              if (failed) throw new Error('stream closed')
              const next = queue.shift()
              if (next !== undefined) yield next
              else await new Promise<void>((resolve) => (wake = resolve))
            }
          })()
        },
      },
    },
  }
  return {
    ctx,
    shown,
    notified,
    pulls,
    subscriptions,
    push: (event: unknown) => push(event),
    drop: () => drop(),
  }
}

describe('gui.cjs toasts', () => {
  test('shows what the first pull returns, then each new event once, with attention for a share request', async () => {
    const win = fakeWindow(async () => ({
      seq: 10,
      toasts: [
        toast(9, {
          title: 'Token Splitwise',
          message: 'No API key is set',
          variant: 'warning',
        }),
      ],
    }))
    const cleanup = load().plugin.setup(win.ctx)
    await waitFor(() => win.shown.length === 1)

    win.push({ type: EVENT, data: toast(10) })
    win.push({ type: EVENT, data: toast(11, { notify: 'n1' }) })
    win.push({ type: EVENT, data: toast(11, { notify: 'n1' }) })
    await waitFor(() => win.shown.length === 2)
    await Bun.sleep(5)

    expect(win.subscriptions[0]?.types).toEqual([EVENT])
    expect(win.pulls).toEqual([{}])
    expect(win.shown).toEqual([
      {
        title: 'Token Splitwise',
        description: 'No API key is set',
        icon: 'warning',
      },
      { title: 'Title 11', description: 'Body 11' },
    ])
    expect(win.notified).toEqual([
      { title: 'Title 11', message: 'Body 11', id: 'token-splitwise.n1' },
    ])
    cleanup?.()
    expect(win.subscriptions[0]?.signal.aborted).toBe(true)
  })

  test('after a dropped stream it subscribes again and reads only what it missed', async () => {
    let seq = 5
    const win = fakeWindow(async (input) => ({
      seq,
      toasts:
        (input as { after?: number }).after === 5 ? [toast(6), toast(7)] : [],
    }))
    const cleanup = load().plugin.setup(win.ctx)
    await waitFor(() => win.pulls.length === 1)

    seq = 7
    win.drop()
    await waitFor(() => win.shown.length === 2)
    win.push({ type: EVENT, data: toast(7) })
    win.push({ type: EVENT, data: toast(8) })
    await waitFor(() => win.shown.length === 3)

    expect(win.pulls).toEqual([{}, { after: 5 }])
    expect(
      win.shown.map((shown) => (shown as { title: string }).title)
    ).toEqual(['Title 6', 'Title 7', 'Title 8'])
    cleanup?.()
  })

  test('ignores malformed toasts and keeps going', async () => {
    const win = fakeWindow(async () => ({
      seq: 1,
      toasts: [null, { seq: 'x', title: 1 }, toast(1)],
    }))
    const cleanup = load().plugin.setup(win.ctx)
    await waitFor(() => win.shown.length === 1)
    win.push({ type: EVENT, data: { seq: 2 } })
    win.push({ type: EVENT })
    win.push({ type: EVENT, data: toast(3) })
    await waitFor(() => win.shown.length === 2)
    cleanup?.()
  })

  test.each([
    [
      'toast.show throws',
      {
        toast: {
          show: () => {
            throw new Error('x')
          },
        },
      },
    ],
    ['attention is missing', { attention: undefined }],
    [
      'attention.notify rejects',
      {
        attention: {
          notify: async () => {
            throw new Error('x')
          },
        },
      },
    ],
    ['the pull rejects', { pull: true }],
  ])('never throws into the host when %s', async (_name, override) => {
    const win = fakeWindow(async () => {
      if ('pull' in override) throw new Error('rpc.unavailable')
      return { seq: 1, toasts: [toast(1, { notify: 'n1' })] }
    })
    const ctx = { ...win.ctx, ...override }
    const cleanup = load().plugin.setup(ctx)
    await waitFor(
      () =>
        win.pulls.length >= 2 ||
        win.notified.length === 1 ||
        'toast' in override ||
        'attention' in override
    )
    await Bun.sleep(5)
    expect(() => cleanup?.()).not.toThrow()
  })

  test.each([
    [
      'no event subscription',
      { client: { rpc: fakeContext().ctx.client.rpc } },
    ],
    ['no toasts', { toast: undefined }],
  ])('does nothing with %s', async (_name, override) => {
    const win = fakeWindow(async () => ({ seq: 1, toasts: [toast(1)] }))
    load().plugin.setup({ ...win.ctx, ...override })
    await Bun.sleep(5)
    expect(win.pulls).toEqual([])
    expect(win.subscriptions).toEqual([])
  })
})

interface Item {
  id: string
  title: string
  bind?: string
  slash?: unknown
  run(): Promise<void>
}

function fakeDashboardWindow(answer: () => Promise<unknown>) {
  const added: [unknown, Item][] = []
  const opened: string[] = []
  const shown: unknown[] = []
  const ctx = {
    ...fakeContext().ctx,
    add: (token: unknown, item: Item) => void added.push([token, item]),
    system: { openExternal: (url: string) => void opened.push(url) },
    toast: { show: (options: unknown) => void shown.push(options) },
  }
  ctx.client = {
    rpc: () => ({ theme: async () => ({}), dashboard: answer }),
  } as unknown as typeof ctx.client
  return { ctx, added, opened, shown }
}

describe('gui.cjs open dashboard', () => {
  test('adds one palette command, with no default keybind or slash command', () => {
    const win = fakeDashboardWindow(async () => ({}))
    load().plugin.setup(win.ctx)

    expect(win.added).toHaveLength(1)
    const [token, item] = win.added[0] ?? []
    expect(token).toBe(COMMAND)
    expect(item).toMatchObject({
      id: 'open-dashboard',
      title: 'Open Token Splitwise dashboard',
    })
    expect(item?.bind).toBeUndefined()
    expect(item?.slash).toBeUndefined()
  })

  test('opens the URL the server half answers in the browser', async () => {
    const win = fakeDashboardWindow(async () => ({
      url: 'https://splitwise.test/',
    }))
    load().plugin.setup(win.ctx)

    await win.added[0]?.[1].run()

    expect(win.opened).toEqual(['https://splitwise.test/'])
    expect(win.shown).toEqual([])
  })

  test.each([
    ['no server URL is set', async () => ({})],
    [
      'the server half cannot be reached',
      async () => {
        throw new Error('rpc.unavailable')
      },
    ],
  ])('shows a warning toast when %s', async (_name, answer) => {
    const win = fakeDashboardWindow(answer)
    load().plugin.setup(win.ctx)

    await win.added[0]?.[1].run()

    expect(win.opened).toEqual([])
    expect(win.shown).toEqual([
      expect.objectContaining({ title: 'Token Splitwise', icon: 'warning' }),
    ])
  })

  const url = { url: 'https://splitwise.test/' }
  test.each([
    ['there is no ctx.add', { add: undefined }, undefined, url],
    ['the SDK has no Command', {}, {}, url],
    ['there is no ctx.system', { system: undefined }, undefined, url],
    ['there is no ctx.toast', { toast: undefined }, undefined, {}],
  ])(
    'never throws into the host when %s',
    async (_name, override, sdk, answer) => {
      const win = fakeDashboardWindow(async () => answer)
      const { plugin } = load(sdk === undefined ? {} : { sdk })
      expect(() => plugin.setup({ ...win.ctx, ...override })).not.toThrow()
      await expect(
        win.added[0]?.[1].run() ?? Promise.resolve()
      ).resolves.toBeUndefined()
    }
  )
})

interface Element {
  type: string
  props: Record<string, unknown> & {
    children?: Element | Element[] | string
    footer?: Element[]
  }
}

interface Shown {
  kind: 'select' | 'confirm' | 'open'
  options?: Record<string, unknown>
  element?: Element
  dismiss(): void
}

type Action = (dialog: Shown) => unknown

const props = (element: unknown) => (element as Element).props
const call = (element: unknown, name: string, ...args: unknown[]) =>
  (props(element)[name] as (...args: unknown[]) => void)(...args)

/** The user's side of a custom dialog: its text field and its footer buttons. */
const field = (dialog: Shown) => props(dialog.element).children as Element
const button = (dialog: Shown, label: string) => {
  const found = props(dialog.element).footer?.find(
    (each) => props(each).children === label
  )
  if (found === undefined) throw new Error(`no ${label} button`)
  return found
}
const NEVER: Action = () => new Promise(() => {})

/** A reply the RPC rejects with, as OpenCode's client rejects with a declared error. */
class Rejection {
  constructor(readonly value: unknown) {}
}

/**
 * A desktop window for the flow commands: the RPC answers with `replies` in order (an Error or a
 * Rejection throws), and each dialog the plugin opens is handed to the next of `actions`.
 */
function flowWindow(replies: unknown[], actions: Action[] = []) {
  const sent = {
    start: [] as unknown[],
    answer: [] as unknown[],
    cancel: [] as unknown[],
  }
  const shown: unknown[] = []
  const dialogs: Shown[] = []
  const added: Item[] = []
  let owner: (() => void)[] | undefined
  const solid = {
    createComponent: (component: (props: unknown) => unknown, props: unknown) =>
      component(props),
    createSignal: <T>(value: T) => [
      () => value,
      (next: T) => void (value = next),
    ],
    onCleanup: (cleanup: () => void) => void owner?.push(cleanup),
  }
  const reply = async () => {
    const next = replies.shift()
    if (next instanceof Error) throw next
    if (next instanceof Rejection) throw next.value
    return next
  }
  const act = (dialog: Shown) => {
    dialogs.push(dialog)
    return actions.shift()?.(dialog)
  }
  const element =
    (type: string) =>
    (props: Element['props']): Element => ({ type, props })
  const ctx = {
    appearance: { mode: () => 'dark' },
    add: (_token: unknown, item: Item) => void added.push(item),
    toast: {
      show: (options: unknown) => void shown.push(options),
    },
    client: {
      rpc: () => ({
        theme: async () => ({}),
        flowStart: async (input: unknown) => {
          sent.start.push(input)
          return reply()
        },
        flowAnswer: async (input: unknown) => {
          sent.answer.push(input)
          return reply()
        },
        flowCancel: async (input: unknown) => {
          sent.cancel.push(input)
          return {}
        },
      }),
    },
    dialogs: {
      select: async (options: Record<string, unknown>) =>
        act({ kind: 'select', options, dismiss: () => {} }),
      confirm: async (options: Record<string, unknown>) =>
        act({ kind: 'confirm', options, dismiss: () => {} }),
      // As the host does, closing the dialog in any way disposes what its render registered.
      open: (render: (handle: { close(): void }) => unknown) => {
        const cleanups: (() => void)[] = []
        const handle = { close: () => cleanups.splice(0).forEach((c) => c()) }
        owner = cleanups
        const rendered = render(handle) as Element
        owner = undefined
        queueMicrotask(() =>
          act({ kind: 'open', element: rendered, dismiss: handle.close })
        )
        return handle
      },
    },
    ui: {
      Dialog: element('Dialog'),
      TextInput: element('TextInput'),
      Button: element('Button'),
    },
  }
  const { plugin } = load({ solid })
  const cleanup = plugin.setup(ctx)
  const command = (id: string) => {
    const item = added.find((each) => each.id === id)
    if (item === undefined) throw new Error(`no ${id} command`)
    return item.run()
  }
  return {
    ctx,
    sent,
    shown,
    dialogs,
    added,
    cleanup,
    command,
  }
}

const step = (seq: number, body: Record<string, unknown>, toasts = []) => ({
  flow: 'f1',
  seq,
  step: body,
  toasts,
})
const DONE = { done: true, toasts: [] }
const SELECT = {
  kind: 'select',
  title: 'Friends',
  placeholder: 'Search',
  current: 1,
  options: [
    { title: 'Add a friend' },
    { title: 'Ann', description: 'friend · 2 groups', group: 'Friends' },
  ],
}
const PROMPT = {
  kind: 'prompt',
  title: 'Group description',
  description: 'Leave blank for none.',
  placeholder: 'Optional',
}

describe('gui.cjs flow commands', () => {
  test('adds Borrow, Lend, Splitwise and Friends with their slash commands and no keybind', () => {
    const win = flowWindow([])

    const flows = win.added.filter((item) => item.id !== 'open-dashboard')
    expect(flows.map(({ id, slash, bind }) => ({ id, slash, bind }))).toEqual([
      { id: 'borrow', slash: { name: 'borrow' }, bind: undefined },
      { id: 'lend', slash: { name: 'lend' }, bind: undefined },
      { id: 'splitwise', slash: { name: 'splitwise' }, bind: undefined },
      { id: 'friends', slash: { name: 'friends' }, bind: undefined },
    ])
    expect(flows.map((item) => item.title)).toEqual([
      'Borrow: providers shared with you',
      'Lend: share your providers',
      'Splitwise: balances, expenses and settle up',
      'Friends: requests, friends and groups',
    ])
    expect(flows[0]).toMatchObject({ group: 'Token Splitwise' })
  })

  test('a select sends the picked index with its seq, and a dismissed one sends null', async () => {
    const win = flowWindow(
      [step(1, SELECT), step(2, SELECT), DONE],
      [() => 1, () => undefined]
    )

    await win.command('friends')

    expect(win.sent.start).toEqual([{ command: 'friends' }])
    expect(win.dialogs[0]?.options).toEqual({
      title: 'Friends',
      placeholder: 'Search',
      current: 1,
      options: [
        { title: 'Add a friend', value: 0 },
        {
          title: 'Ann',
          value: 1,
          description: 'friend · 2 groups',
          group: 'Friends',
        },
      ],
    })
    expect(win.sent.answer).toEqual([
      { flow: 'f1', seq: 1, answer: 1 },
      { flow: 'f1', seq: 2, answer: null },
    ])
    expect(win.sent.cancel).toEqual([])
  })

  test('a dismissed confirm sends false, a confirmed one true', async () => {
    const confirm = {
      kind: 'confirm',
      title: 'Remove Ann?',
      message: 'Ann stops seeing your groups.',
      confirm: 'Remove',
    }
    const win = flowWindow(
      [step(1, confirm), step(2, confirm), DONE],
      [() => false, () => true]
    )

    await win.command('friends')

    expect(win.dialogs[0]?.options).toEqual({
      title: 'Remove Ann?',
      description: 'Ann stops seeing your groups.',
      confirm: 'Remove',
      danger: false,
    })
    expect(win.sent.answer).toEqual([
      { flow: 'f1', seq: 1, answer: false },
      { flow: 'f1', seq: 2, answer: true },
    ])
  })

  test('a danger confirm asks the host for its danger dialog', async () => {
    const win = flowWindow(
      [
        step(1, {
          kind: 'confirm',
          title: 'Remove Ann?',
          message: 'Ann stops seeing your groups.',
          danger: true,
        }),
        DONE,
      ],
      [() => false]
    )

    await win.command('friends')

    expect(win.dialogs[0]?.options).toMatchObject({ danger: true })
  })

  test('the prompt submits a blank field and a typed value; Cancel and a dismiss send null', async () => {
    const win = flowWindow(
      [
        step(1, PROMPT),
        step(2, PROMPT),
        step(3, PROMPT),
        step(4, PROMPT),
        DONE,
      ],
      [
        (dialog) => call(field(dialog), 'onSubmit', ''),
        (dialog) => {
          call(field(dialog), 'onInput', 'Weekend trip')
          call(button(dialog, 'Submit'), 'onClick')
        },
        (dialog) => call(button(dialog, 'Cancel'), 'onClick'),
        (dialog) => dialog.dismiss(),
      ]
    )

    await win.command('friends')

    expect(props(win.dialogs[0]?.element)).toMatchObject({
      title: 'Group description',
      description: 'Leave blank for none.',
    })
    expect(props(field(win.dialogs[0] as Shown))).toMatchObject({
      label: 'Group description',
      placeholder: 'Optional',
      autofocus: true,
    })
    expect(win.sent.answer).toEqual([
      { flow: 'f1', seq: 1, answer: '' },
      { flow: 'f1', seq: 2, answer: 'Weekend trip' },
      { flow: 'f1', seq: 3, answer: null },
      { flow: 'f1', seq: 4, answer: null },
    ])
  })

  test("an alert keeps its message's newlines, as selectable text, and OK sends null", async () => {
    const message = 'Ready to use:\n  claude-sonnet · Ann\n  gpt-5 · Ann'
    const win = flowWindow(
      [step(1, { kind: 'alert', title: 'Borrowing', message }), DONE],
      [(dialog) => call(button(dialog, 'OK'), 'onClick')]
    )

    await win.command('borrow')

    const text = props(win.dialogs[0]?.element).children as unknown as {
      textContent: string
      style: Record<string, string>
    }
    expect(text.textContent).toBe(message)
    expect(text.style).toEqual({ whiteSpace: 'pre-wrap', userSelect: 'text' })
    expect(win.sent.answer).toEqual([{ flow: 'f1', seq: 1, answer: null }])
  })

  test('shows the toasts of every reply, mapping their variants', async () => {
    const win = flowWindow(
      [
        step(1, SELECT, [
          { title: 'Token Splitwise', message: 'Saved', variant: 'success' },
          { title: 'Token Splitwise', message: 'Heads up', variant: 'warning' },
        ] as never),
        {
          done: true,
          toasts: [
            { title: 'Token Splitwise', message: 'Failed', variant: 'error' },
            { title: 'Token Splitwise', message: 'Note', variant: 'info' },
          ],
        },
      ],
      [() => 0]
    )

    await win.command('friends')

    expect(win.shown).toEqual([
      { title: 'Token Splitwise', description: 'Saved', variant: 'success' },
      { title: 'Token Splitwise', description: 'Heads up', icon: 'warning' },
      { title: 'Token Splitwise', description: 'Failed', variant: 'error' },
      { title: 'Token Splitwise', description: 'Note' },
    ])
  })

  test('a failed answer shows an error toast and cancels the flow', async () => {
    const win = flowWindow(
      [step(1, SELECT), new Error('rpc.internal')],
      [() => 0]
    )

    await win.command('friends')

    expect(win.shown).toEqual([
      expect.objectContaining({ title: 'Token Splitwise', variant: 'error' }),
    ])
    expect(win.sent.cancel).toEqual([{ flow: 'f1' }])
  })

  test('a refused answer ends the flow with one generic warning, none of the server text', async () => {
    const win = flowWindow(
      [
        step(1, SELECT),
        new Rejection({ type: 'refused', message: 'server text', data: null }),
      ],
      [() => 0]
    )

    await win.command('friends')

    expect(win.shown).toEqual([
      {
        title: 'Token Splitwise',
        description:
          "Token Splitwise couldn't use that answer. Run the command again.",
        icon: 'warning',
      },
    ])
    expect(win.sent.cancel).toEqual([{ flow: 'f1' }])
  })

  test(`the prompt takes at most ${MAX_PROMPT_LENGTH} code points; over that it sends nothing`, async () => {
    const most = '😀'.repeat(MAX_PROMPT_LENGTH)
    const states: unknown[] = []
    const state = (dialog: Shown) =>
      states.push({
        invalid: props(field(dialog)).invalid,
        disabled: props(button(dialog, 'Submit')).disabled,
      })
    const win = flowWindow(
      [step(1, PROMPT), DONE],
      [
        (dialog) => {
          call(field(dialog), 'onInput', `${most}a`)
          state(dialog)
          call(field(dialog), 'onSubmit', `${most}a`)
          call(button(dialog, 'Submit'), 'onClick')
          call(field(dialog), 'onInput', most)
          state(dialog)
          call(button(dialog, 'Submit'), 'onClick')
        },
      ]
    )

    await win.command('friends')

    expect(states).toEqual([
      { invalid: true, disabled: true },
      { invalid: false, disabled: false },
    ])
    expect(win.sent.answer).toEqual([{ flow: 'f1', seq: 1, answer: most }])
  })

  test('a failed start shows an error toast and has no flow to cancel', async () => {
    const win = flowWindow([new Error('rpc.unavailable')])

    await win.command('friends')

    expect(win.shown).toEqual([expect.objectContaining({ variant: 'error' })])
    expect(win.sent.cancel).toEqual([])
  })

  test('the plugin going away cancels the running flow', async () => {
    const win = flowWindow([step(1, SELECT)], [NEVER])
    void win.command('friends')
    await waitFor(() => win.dialogs.length === 1)

    win.cleanup?.()

    expect(win.sent.cancel).toEqual([{ flow: 'f1' }])
  })

  test('a second command while a flow runs starts none and says one is open', async () => {
    const win = flowWindow([step(1, SELECT)], [NEVER])
    void win.command('friends')
    await waitFor(() => win.dialogs.length === 1)

    await win.command('borrow')

    expect(win.sent.start).toEqual([{ command: 'friends' }])
    expect(win.shown).toEqual([
      expect.objectContaining({ title: 'Token Splitwise' }),
    ])
    win.cleanup?.()
  })

  test('after a flow ends, the next command starts a new one', async () => {
    const win = flowWindow([DONE, DONE])

    await win.command('friends')
    await win.command('lend')

    expect(win.sent.start).toEqual([
      { command: 'friends' },
      { command: 'lend' },
    ])
  })

  test('an unknown step kind ends the flow with an error toast and a cancel', async () => {
    const win = flowWindow([step(1, { kind: 'upload', title: 'x' })])

    await win.command('friends')

    expect(win.shown).toEqual([expect.objectContaining({ variant: 'error' })])
    expect(win.sent.cancel).toEqual([{ flow: 'f1' }])
  })
})
