import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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
}: {
  storage?: Map<string, string>
  localStorage?: unknown
  observer?: unknown
  sdk?: unknown
} = {}) {
  const module = { exports: {} as Plugin }
  const documentElement = { dataset: {} }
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
      throw new Error(`the host does not share ${name}`)
    },
    module,
    module.exports,
    { documentElement },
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
