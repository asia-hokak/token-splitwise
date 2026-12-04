import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const CODE = readFileSync(join(import.meta.dir, 'gui.cjs'), 'utf8')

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
}: {
  storage?: Map<string, string>
  localStorage?: unknown
  observer?: unknown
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
  new Function(
    'require',
    'module',
    'exports',
    'document',
    'localStorage',
    'MutationObserver',
    'setInterval',
    'clearInterval',
    CODE
  )(
    () => {
      throw new Error('gui.cjs must not require anything')
    },
    module,
    module.exports,
    { documentElement },
    localStorage,
    observer,
    setInterval,
    clearInterval
  )
  return { plugin: module.exports, documentElement, interval }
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
