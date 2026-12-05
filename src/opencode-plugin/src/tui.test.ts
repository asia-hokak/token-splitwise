import { unwrap } from '@token-splitwise/sdk'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, existsSync } from 'node:fs'
import type { Config } from './config'
import { followTerminalWidth } from './format'
import { SETTINGS } from './settings'
import { readSettings, saveSettings } from './settings-file'
import {
  ENV,
  KEY,
  SESSION,
  fakeContext,
  removeDataHomes,
  stubFetch,
  tempDataHome,
  waitFor,
} from './test-support'
import plugin, {
  type Command,
  type SlashCommand,
  applySettings,
  checkProxyKey,
  openSplitwise,
  runCommand,
  setupCommands,
  startBackground,
} from './tui'

const listBorrow: Command = async (_ui, client) => {
  await unwrap(client.GET('/borrow', {}))
}

afterEach(removeDataHomes)

describe('setupCommands', () => {
  test('registers /borrow, /lend, /splitwise and /friends as slash commands', () => {
    const { ctx } = fakeContext()
    let commands: readonly SlashCommand[] = []
    setupCommands(
      {
        ...ctx,
        keymap: { layer: (factory) => (commands = factory().commands) },
      },
      ENV,
      fetch,
      async () => undefined
    )

    expect(commands.map((command) => command.slash.name)).toEqual([
      'borrow',
      'lend',
      'splitwise',
      'friends',
    ])
    expect(plugin.id).toBe('token-splitwise')
  })
})

describe('list rows', () => {
  afterEach(() => followTerminalWidth(() => undefined))

  test('fit the terminal width OpenCode reports, not only the dialog size', async () => {
    const { ctx, shown } = fakeContext([undefined])
    let commands: readonly SlashCommand[] = []
    const { fetchImpl } = stubFetch((request) =>
      Response.json({
        items:
          new URL(request.url).pathname === '/api/borrow'
            ? [
                {
                  provider: {
                    id: 'prov_k',
                    kind: 'openai_compatible',
                    display_name: 'Team Kimi',
                    models: [
                      {
                        id: 'k1',
                        display_name: 'Kimi K3 Long Context Preview',
                      },
                      { id: 'k2', display_name: 'Kimi K3 Turbo Instruct' },
                      { id: 'k3', display_name: 'Kimi K3 Mini' },
                    ],
                  },
                  owner: {
                    id: 'u_a',
                    handle: 'alice',
                    display_name: 'Alice Lender',
                  },
                  via: { type: 'user', id: 'u_a' },
                  usable: false,
                },
              ]
            : [],
        next_cursor: null,
      })
    )
    setupCommands(
      {
        ...ctx,
        renderer: { width: 80 },
        keymap: { layer: (factory) => (commands = factory().commands) },
      },
      ENV,
      fetchImpl,
      async () => undefined
    )

    await commands.find((command) => command.slash.name === 'borrow')?.run()

    expect(shown[0]?.options?.[0]?.description).toBe('from Alice Lender')
  })
})

describe('runCommand', () => {
  test('offers the settings, without a request, when the server URL is missing', async () => {
    const { ctx, shown, toasts } = fakeContext([undefined])
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ items: [] })
    )

    expect(await runCommand(ctx, {}, fetchImpl, listBorrow)).toBeUndefined()

    expect(requests).toHaveLength(0)
    expect(toasts).toEqual([])
    expect(shown).toEqual([
      {
        kind: 'select',
        title: 'Token Splitwise is not set up: no server URL is set.',
        options: [{ title: 'Open settings', value: SETTINGS }],
        current: SETTINGS,
      },
    ])
  })

  test('offers the settings when there is no session token', async () => {
    const { ctx, shown } = fakeContext(['Open settings'])
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ items: [] })
    )

    expect(
      await runCommand(
        ctx,
        { TOKEN_SPLITWISE_URL: ENV.TOKEN_SPLITWISE_URL },
        fetchImpl,
        listBorrow
      )
    ).toBe(SETTINGS)

    expect(requests).toHaveLength(0)
    expect(shown[0]?.title).toBe('Token Splitwise has no session token yet.')
  })

  test('sends the session as a bearer token to <server>/api without following redirects', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ items: [] })
    )

    await runCommand(ctx, ENV, fetchImpl, listBorrow)

    expect(toasts).toEqual([])
    expect(requests[0]?.url).toBe('https://splitwise.test/api/borrow')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(requests[0]?.redirect).toBe('error')
  })

  test('uses the saved URL and session token', async () => {
    const { ctx, toasts } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', sessionToken: SESSION })
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ items: [] })
    )

    await runCommand(ctx, env, fetchImpl, listBorrow)

    expect(toasts).toEqual([])
    expect(requests[0]?.url).toBe('https://saved.test/api/borrow')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
  })

  test('says why the settings file was ignored when that leaves it unconfigured', async () => {
    const { ctx, shown, toasts } = fakeContext([undefined])
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', sessionToken: SESSION })
    chmodSync(path, 0o640)

    await runCommand(ctx, env, fetch, listBorrow)

    expect(shown[0]?.title).toBe(
      'Token Splitwise is not set up: no server URL is set.'
    )
    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message: `Ignored the settings file ${path}: other users can read or change it; run "chmod 600 ${path}".`,
        variant: 'warning',
      },
    ])
  })

  test('names the server origin when it cannot be reached', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError('ECONNREFUSED')
    })

    await runCommand(ctx, ENV, fetchImpl, listBorrow)

    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message:
          'Could not reach the Token Splitwise server at https://splitwise.test.',
        variant: 'error',
      },
    ])
  })

  test('says the server timed out when the request is aborted by the timeout', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new DOMException('timed out', 'TimeoutError')
    })

    await runCommand(ctx, ENV, fetchImpl, listBorrow)

    expect(toasts[0]?.message).toBe(
      'The Token Splitwise server at https://splitwise.test did not answer within 10 s.'
    )
  })

  test('turns an expired session into a login hint without echoing the body or token', async () => {
    const { ctx, toasts } = fakeContext()
    const body = {
      error: { code: 'unauthorized', message: `bad token ${SESSION}` },
    }
    const { fetchImpl } = stubFetch(() => Response.json(body, { status: 401 }))

    await runCommand(ctx, ENV, fetchImpl, listBorrow)

    expect(toasts.map((toast) => toast.message)).toEqual([
      'Your Token Splitwise session expired or was revoked. Paste a new session token in /splitwise → Settings.',
    ])
    expect(JSON.stringify(toasts)).not.toContain(SESSION)
  })

  test('hides the details of an unexpected error', async () => {
    const { ctx, toasts } = fakeContext()

    await runCommand(ctx, ENV, fetch, async () => {
      throw new Error(`internal detail ${SESSION}`)
    })

    expect(toasts.map((toast) => toast.message)).toEqual([
      'Something unexpected went wrong. Try again, or use the dashboard.',
    ])
  })
})

describe('checkProxyKey', () => {
  const CONFIG: Config = {
    apiBaseUrl: 'https://splitwise.test/api',
    proxyBaseUrl: 'https://splitwise.test/v1',
    sessionToken: SESSION,
    apiKey: KEY,
  }

  test('shows one warning toast without the key when the server refuses it', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json(
        { error: { code: 'unauthorized', message: `bad key ${KEY}` } },
        { status: 401 }
      )
    )

    await checkProxyKey(ctx.ui, CONFIG, fetchImpl)

    expect(requests[0]?.url).toBe('https://splitwise.test/v1/models')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${KEY}`)
    expect(requests[0]?.redirect).toBe('error')
    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message:
          'The server refused the Token Splitwise API key (HTTP 401). Set a new one in /splitwise → Settings.',
        variant: 'warning',
      },
    ])
    expect(JSON.stringify(toasts)).not.toContain(KEY)
  })

  test('names the server origin when it cannot be reached', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError(`ECONNREFUSED; Authorization: Bearer ${KEY}`)
    })

    await checkProxyKey(ctx.ui, CONFIG, fetchImpl)

    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message:
          "Token Splitwise couldn't reach https://splitwise.test. Check the server in /splitwise → Settings and that it is running.",
        variant: 'warning',
      },
    ])
    expect(JSON.stringify(toasts)).not.toContain(KEY)
  })

  test('stays quiet when the server lists the models', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ object: 'list', data: [] })
    )

    await checkProxyKey(ctx.ui, CONFIG, fetchImpl)

    expect(requests).toHaveLength(1)
    expect(toasts).toEqual([])
  })

  test('says how to borrow, without a request, when a session token is set but no key', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({}, { status: 401 })
    )

    await checkProxyKey(ctx.ui, { ...CONFIG, apiKey: undefined }, fetchImpl)

    expect(requests).toHaveLength(0)
    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message:
          'To use models shared with you, add an API key in /splitwise → Settings.',
        variant: 'info',
      },
    ])
  })

  test('stays quiet without a request when neither a session token nor a key is set', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({}, { status: 401 })
    )

    await checkProxyKey(
      ctx.ui,
      { ...CONFIG, sessionToken: undefined, apiKey: undefined },
      fetchImpl
    )

    expect(requests).toHaveLength(0)
    expect(toasts).toEqual([])
  })
})

describe('setup', () => {
  // Bun's test runner fails the test on an unhandled rejection.
  test('a toast that throws on the key check does not reject into OpenCode', async () => {
    const { ctx } = fakeContext()
    const attempted: string[] = []
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({}, { status: 401 })
    )
    const names = [
      'TOKEN_SPLITWISE_URL',
      'TOKEN_SPLITWISE_SESSION_TOKEN',
      'TOKEN_SPLITWISE_API_KEY',
      'XDG_DATA_HOME',
    ]
    const saved = names.map((name) => process.env[name])
    for (const name of names) delete process.env[name]
    process.env.TOKEN_SPLITWISE_URL = 'https://splitwise.test'
    process.env.TOKEN_SPLITWISE_API_KEY = KEY
    process.env.XDG_DATA_HOME = tempDataHome().env.XDG_DATA_HOME
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(fetchImpl)
    try {
      const dispose = plugin.setup({
        ...ctx,
        ui: {
          ...ctx.ui,
          toast: {
            show: ({ message }) => {
              attempted.push(message)
              throw new Error('toast failed')
            },
          },
        },
      })
      await waitFor(() =>
        attempted.some((message) => message.includes('HTTP 401'))
      )
      await Bun.sleep(10)
      await dispose?.()

      expect(requests.map((request) => request.url)).toEqual([
        'https://splitwise.test/v1/models',
      ])
    } finally {
      fetchSpy.mockRestore()
      names.forEach((name, index) => {
        const value = saved[index]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      })
    }
  })
})

const OTHER_SESSION = 'other-session-placeholder'

function fakeServer() {
  const { fetchImpl, requests } = stubFetch((request) => {
    const path = new URL(request.url).pathname
    if (path === '/api/notifications')
      return Response.json({ items: [], next_cursor: null })
    if (path === '/api/events')
      return new Response(
        new ReadableStream({ pull: () => new Promise<void>(() => {}) }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    if (path === '/v1/models') return Response.json({}, { status: 401 })
    if (path === '/api/me/preferences') return Response.json({})
    throw new Error(`unexpected request ${path}`)
  })
  const streams = () =>
    requests.filter((request) => request.url.endsWith('/api/events'))
  return { fetchImpl, requests, streams }
}

describe('startBackground', () => {
  test('restart stops the old notifier and starts one with the new settings', async () => {
    const { ctx } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const server = fakeServer()

    const background = startBackground(ctx, env, server.fetchImpl)
    await waitFor(() => server.streams().length === 1)
    saveSettings(env, { url: 'https://b.test', sessionToken: OTHER_SESSION })
    await background.restart()
    await waitFor(() => server.streams().length === 2)
    await background.stop()

    const [first, second] = server.streams()
    expect(first?.url).toBe('https://a.test/api/events')
    expect(first?.signal.aborted).toBe(true)
    expect(second?.url).toBe('https://b.test/api/events')
    expect(second?.headers.get('Authorization')).toBe(`Bearer ${OTHER_SESSION}`)
    expect(second?.signal.aborted).toBe(true)
  })

  test('starts the notifier on restart once settings are saved', async () => {
    const { ctx } = fakeContext()
    const { env } = tempDataHome()
    const server = fakeServer()

    const background = startBackground(ctx, env, server.fetchImpl)
    await Bun.sleep(10)
    expect(server.requests).toEqual([])
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    await background.restart()
    await waitFor(() => server.streams().length === 1)
    await background.stop()
  })

  test('clears the saved stream position only when the session token changes', async () => {
    const { ctx, stored } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const server = fakeServer()

    const background = startBackground(ctx, env, server.fetchImpl)
    await waitFor(() => server.streams().length === 1)
    Object.assign(stored.get('notifier') ?? {}, {
      lastEventId: 'n5',
      seenIds: ['n4', 'n5'],
    })
    await background.restart()
    await waitFor(() => server.streams().length === 2)
    saveSettings(env, { url: 'https://a.test', sessionToken: OTHER_SESSION })
    await background.restart()
    await waitFor(() => server.streams().length === 3)
    await background.stop()

    expect(
      server.streams().map((request) => request.headers.get('Last-Event-ID'))
    ).toEqual([null, 'n5', null])
    expect(stored.get('notifier')).not.toHaveProperty('lastEventId')
    expect(stored.get('notifier')).not.toHaveProperty('seenIds')
  })

  test.each([
    ['the same account on the same server', {}, 'n5'],
    ['another account', { sessionToken: OTHER_SESSION }, null],
    ['another server', { url: 'https://b.test' }, null],
  ])(
    'an OpenCode start with %s resumes from the saved stream position only if it is theirs',
    async (_name, change, expected) => {
      const saved = {}
      const { env } = tempDataHome()
      const firstStream = async () => {
        const { ctx, stored } = fakeContext()
        stored.set('notifier', saved)
        const server = fakeServer()
        const background = startBackground(ctx, env, server.fetchImpl)
        await waitFor(() => server.streams().length === 1)
        await background.stop()
        return server.streams()[0]?.headers.get('Last-Event-ID')
      }
      saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
      await firstStream()
      Object.assign(saved, { lastEventId: 'n5', seenIds: ['n5'] })

      saveSettings(env, {
        url: 'https://a.test',
        sessionToken: SESSION,
        ...change,
      })
      expect(await firstStream()).toBe(expected)
      expect(JSON.stringify(saved)).not.toContain(OTHER_SESSION)
      expect(JSON.stringify(saved)).not.toContain(SESSION)
    }
  )

  test('listens for model steps before it returns, with a fresh storage', async () => {
    const { ctx } = fakeContext()
    const listening: string[] = []
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const server = fakeServer()

    const background = startBackground(
      {
        ...ctx,
        data: {
          ...ctx.data,
          on: (type) => {
            listening.push(type)
            return () => {}
          },
        },
      },
      env,
      server.fetchImpl
    )
    expect(listening).toContain('session.step.started')
    await waitFor(() => server.streams().length === 1)
    await background.stop()
  })

  test('a failed restart does not block the next one', async () => {
    const { ctx } = fakeContext()
    let failSave = false
    const failing = {
      ...ctx,
      storage: {
        store: <Value extends object>(
          key: string,
          options: { readonly initial: Value }
        ) => {
          const [value, save] = ctx.storage.store(key, options)
          return [
            value,
            async (mutate: (draft: Value) => void) => {
              if (failSave) throw new Error('disk full')
              await save(mutate)
            },
          ] as const
        },
      },
    }
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const server = fakeServer()

    const background = startBackground(failing, env, server.fetchImpl)
    await waitFor(() => server.streams().length === 1)
    saveSettings(env, { url: 'https://a.test', sessionToken: OTHER_SESSION })
    failSave = true
    await expect(background.restart()).rejects.toThrow('disk full')
    failSave = false
    await background.restart()
    await waitFor(() => server.streams().length === 2)
    await background.stop()

    expect(server.streams()[1]?.headers.get('Authorization')).toBe(
      `Bearer ${OTHER_SESSION}`
    )
  })

  test('re-runs the startup checks on restart', async () => {
    const { ctx, toasts } = fakeContext()
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://a.test' })
    const server = fakeServer()

    const background = startBackground(ctx, env, server.fetchImpl)
    await waitFor(() => toasts.length === 1)
    chmodSync(path, 0o644)
    await background.restart()
    await waitFor(() => toasts.length === 2)
    await background.stop()

    expect(toasts.map(({ message, variant }) => [variant, message])).toEqual([
      [
        'warning',
        'Token Splitwise notifications are off: paste a session token in /splitwise → Settings.',
      ],
      [
        'warning',
        `Ignored the settings file ${path}: other users can read or change it; run "chmod 600 ${path}".`,
      ],
    ])
    expect(server.requests).toEqual([])
  })

  test('re-runs the key check with the settings in effect after a restart', async () => {
    const { ctx, toasts } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const server = fakeServer()

    const background = startBackground(ctx, env, server.fetchImpl)
    await waitFor(() => toasts.length === 1)
    saveSettings(env, {
      url: 'https://a.test',
      sessionToken: SESSION,
      apiKey: KEY,
    })
    await background.restart()
    await waitFor(() => toasts.length === 2)
    await background.stop()

    expect(toasts.map(({ message, variant }) => [variant, message])).toEqual([
      [
        'info',
        'To use models shared with you, add an API key in /splitwise → Settings.',
      ],
      [
        'warning',
        'The server refused the Token Splitwise API key (HTTP 401). Set a new one in /splitwise → Settings.',
      ],
    ])
    const models = server.requests.filter((request) =>
      request.url.endsWith('/v1/models')
    )
    expect(models.map((request) => request.url)).toEqual([
      'https://a.test/v1/models',
    ])
    expect(models[0]?.headers.get('Authorization')).toBe(`Bearer ${KEY}`)
  })

  test('reports the theme with the session token, and only with one', async () => {
    const { ctx } = fakeContext()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test' })
    const server = fakeServer()
    const preferences = () =>
      server.requests.filter((request) =>
        request.url.endsWith('/api/me/preferences')
      )

    const background = startBackground(ctx, env, server.fetchImpl)
    await Bun.sleep(10)
    expect(preferences()).toEqual([])
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    await background.restart()
    await waitFor(() => preferences().length === 1)
    await background.stop()

    expect(preferences()[0]?.method).toBe('PUT')
    expect(preferences()[0]?.headers.get('Authorization')).toBe(
      `Bearer ${SESSION}`
    )
    expect(await preferences()[0]?.json()).toEqual({
      theme: 'opencode',
      mode: 'dark',
      source: 'tui',
    })
  })

  // Bun's test runner fails the test on an unhandled rejection.
  test('a first start that throws does not reject into OpenCode', async () => {
    const { ctx } = fakeContext()
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    chmodSync(path, 0o644)
    let attempts = 0
    const throwing = {
      ...ctx,
      ui: {
        ...ctx.ui,
        toast: {
          show: () => {
            attempts++
            throw new Error('toast failed')
          },
        },
      },
    }

    const background = startBackground(throwing, env, fakeServer().fetchImpl)
    await waitFor(() => attempts === 1)
    await Bun.sleep(10)
    await background.stop()
  })
})

describe('applySettings', () => {
  test('reloads the server half, then restarts the TUI side, and returns the server answer', async () => {
    const order: string[] = []
    const { ctx } = fakeContext([], async () => {
      order.push('server')
      return { status: 'ready', models: 2 }
    })
    const background = {
      restart: async () => void order.push('tui'),
      stop: async () => {},
    }

    expect(await applySettings(ctx, background)).toEqual({
      status: 'ready',
      models: 2,
    })
    expect(order).toEqual(['server', 'tui'])
  })

  test.each(['reload_failed', 'refresh_failed'] as const)(
    'passes on the status %p from the server half',
    async (status) => {
      const { ctx } = fakeContext([], async () => ({ status, models: 1 }))

      expect(
        await applySettings(ctx, {
          restart: async () => {},
          stop: async () => {},
        })
      ).toEqual({ status, models: 1 })
    }
  )

  test.each([
    ['fails', () => Promise.reject(new Error('rpc.unavailable'))],
    ['answers in an unexpected shape', async () => ({ status: 'odd' })],
  ])(
    'still restarts the TUI side when the server half %s',
    async (_name, answer) => {
      let restarted = false
      const { ctx } = fakeContext([], answer)

      const result = await applySettings(ctx, {
        restart: async () => void (restarted = true),
        stop: async () => {},
      })

      expect(result).toBeUndefined()
      expect(restarted).toBe(true)
    }
  )
})

function meServer(respond: () => Response) {
  return stubFetch((request) => {
    if (new URL(request.url).pathname === '/api/me') return respond()
    throw new Error(`unexpected request ${request.url}`)
  })
}

const ME = {
  id: 'u_1',
  handle: 'alice',
  display_name: 'Alice',
  created_at: '2026-01-01T00:00:00Z',
}

describe('openSplitwise', () => {
  test('opens with only Settings, highlighted, when nothing is set up', async () => {
    const { ctx, shown } = fakeContext(['Settings'])
    const { fetchImpl, requests } = meServer(() => Response.json(ME))

    expect(await openSplitwise(ctx, {}, fetchImpl)).toBe(SETTINGS)

    expect(requests).toHaveLength(0)
    expect(shown).toEqual([
      {
        kind: 'select',
        title: 'Splitwise · Not set up yet',
        options: [
          {
            title: 'Settings',
            value: SETTINGS,
            description: 'Server, API key and session token',
          },
        ],
        current: SETTINGS,
      },
    ])
  })

  test('checks the session with GET /api/me, then lists the items with Settings last', async () => {
    const { ctx, shown } = fakeContext([undefined])
    const { fetchImpl, requests } = meServer(() => Response.json(ME))

    await openSplitwise(ctx, ENV, fetchImpl)

    expect(requests[0]?.url).toBe('https://splitwise.test/api/me')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(requests[0]?.redirect).toBe('error')
    expect(shown[0]?.title).toBe('Splitwise')
    expect(shown[0]?.options?.map((option) => option.title)).toEqual([
      'Balances',
      'Expenses',
      'Activity',
      'Settle up',
      'Settlements',
      'Settings',
    ])
  })

  test.each([
    [
      'expired',
      () => Response.json({}, { status: 401 }),
      'Splitwise · Your session expired or was revoked.',
    ],
    [
      'unreachable',
      () => {
        throw new TypeError('ECONNREFUSED')
      },
      'Splitwise · Could not reach the Token Splitwise server at https://splitwise.test.',
    ],
  ])(
    'says why when the session is %s, with Settings first',
    async (_name, respond, title) => {
      const { ctx, shown, toasts } = fakeContext(['Settings'])

      expect(await openSplitwise(ctx, ENV, meServer(respond).fetchImpl)).toBe(
        SETTINGS
      )

      expect(shown[0]?.title).toBe(title)
      expect(shown[0]?.options?.map((option) => option.title)).toEqual([
        'Settings',
      ])
      expect(shown[0]?.current).toBe(SETTINGS)
      expect(toasts).toEqual([])
    }
  )
})

describe('commands open the Settings screen', () => {
  function registered(answers: (string | boolean | undefined)[]) {
    const tui = fakeContext(answers)
    let commands: readonly SlashCommand[] = []
    const { env, path } = tempDataHome()
    setupCommands(
      {
        ...tui.ctx,
        keymap: { layer: (factory) => (commands = factory().commands) },
      },
      env,
      meServer(() => Response.json(ME)).fetchImpl,
      async () => undefined
    )
    const run = (name: string) =>
      commands.find((command) => command.slash.name === name)?.run()
    return { ...tui, env, path, run }
  }

  test.each([
    ['splitwise', 'Settings'],
    ['borrow', 'Open settings'],
    ['lend', 'Open settings'],
    ['friends', 'Open settings'],
  ])('/%s without a session', async (name, option) => {
    const { shown, run } = registered([option, undefined])

    await run(name)

    expect(shown).toHaveLength(2)
    expect(shown[1]?.title).toBe('Token Splitwise settings')
  })

  test.each([
    ['Cancel', false],
    [undefined, false],
    ['Forget settings', true],
  ])(
    'Forget saved settings asks with Cancel first; %p forgets: %p',
    async (answer, forgotten) => {
      const { shown, env, path, run } = registered([
        'Settings',
        'Forget saved settings',
        answer,
        undefined,
      ])
      saveSettings(env, { url: 'https://splitwise.test', apiKey: KEY })

      await run('splitwise')

      expect(shown[2]).toEqual({
        kind: 'select',
        title:
          "Forget saved settings\nForget the saved server, API key and session token? The API key this computer created is revoked; a pasted one is not, so revoke it in the dashboard's Settings → API keys if this computer should lose access.",
        options: [
          { title: 'Cancel', value: false },
          { title: 'Forget settings', value: true },
        ],
      })
      expect(existsSync(path)).toBe(!forgotten)
    }
  )

  test.each([
    ['Cancel', 'https://splitwise.test'],
    [undefined, 'https://splitwise.test'],
    ['Change server', 'https://other.test'],
  ])(
    'Change the server asks with Cancel first; %p leaves the server at %p',
    async (answer, url) => {
      const { shown, env, run } = registered([
        'Settings',
        'Server',
        'Change the server',
        'https://other.test',
        answer,
        undefined,
      ])
      saveSettings(env, { url: 'https://splitwise.test', apiKey: KEY })

      await run('splitwise')

      expect(shown[4]).toEqual({
        kind: 'select',
        title:
          'Change the server\nChanging the server removes the saved API key and session token from this computer, revokes the API key it created, if any, and signs that session out. Continue?',
        options: [
          { title: 'Cancel', value: false },
          { title: 'Change server', value: true },
        ],
      })
      expect(readSettings(env).settings.url).toBe(url)
    }
  )
})

describe('a destructive confirm in the TUI', () => {
  const page = (items: unknown[]) => Response.json({ items, next_cursor: null })
  const BOB = { id: 'u_bob', handle: 'bob', display_name: 'Bob' }

  function slash(
    name: string,
    answers: (string | boolean | undefined)[],
    respond: (route: string) => Response | undefined
  ) {
    const tui = fakeContext(answers)
    let commands: readonly SlashCommand[] = []
    const { fetchImpl, requests } = stubFetch((request) => {
      const route = `${request.method} ${new URL(request.url).pathname}`
      const answer = respond(route)
      if (answer === undefined) throw new Error(`unexpected request ${route}`)
      return answer
    })
    setupCommands(
      {
        ...tui.ctx,
        keymap: { layer: (factory) => (commands = factory().commands) },
      },
      { ...ENV, ...tempDataHome().env },
      fetchImpl,
      async () => undefined
    )
    const run = () =>
      commands.find((command) => command.slash.name === name)?.run()
    return { ...tui, requests, run }
  }

  const friendsServer = (route: string) => {
    if (route === 'GET /api/friend-requests') return page([])
    if (route === 'GET /api/friends')
      return page([
        {
          user: BOB,
          since: '2026-12-01T00:00:00Z',
          net: { amount: '0', currency: 'USD' },
        },
      ])
    if (route === 'DELETE /api/friends/u_bob')
      return new Response(null, { status: 204 })
    return undefined
  }

  test.each([
    ['Cancel', []],
    [undefined, []],
    ['Remove friend', ['DELETE /api/friends/u_bob']],
  ])(
    'is a select with Cancel first and no other row preselected; %p sends %p',
    async (answer, sent) => {
      const { shown, requests, run } = slash(
        'friends',
        ['Friends', 'Bob', answer],
        friendsServer
      )

      await run()

      expect(shown).toHaveLength(3)
      expect(shown[2]).toEqual({
        kind: 'select',
        title:
          'Remove Bob?\nThis revokes direct shares between you and @bob in both directions. Your balance with them stays.',
        options: [
          { title: 'Cancel', value: false },
          { title: 'Remove friend', value: true },
        ],
      })
      expect(
        requests
          .filter((request) => request.method !== 'GET')
          .map(
            (request) => `${request.method} ${new URL(request.url).pathname}`
          )
      ).toEqual(sent)
    }
  )

  test('a confirm that is not destructive stays OpenCode confirm', async () => {
    const { shown, run } = slash(
      'splitwise',
      ['Settle up', 'Carol', '1', false],
      (route) => {
        if (route === 'GET /api/me') return Response.json(ME)
        if (route === 'GET /api/balances')
          return Response.json({
            entries: [
              {
                counterparty: {
                  type: 'user',
                  id: 'u_carol',
                  display_name: 'Carol',
                },
                net: { amount: '-1', currency: 'USD' },
              },
            ],
          })
        return undefined
      }
    )

    await run()

    expect(shown.at(-1)).toMatchObject({ kind: 'confirm', title: 'Settle up' })
  })
})

describe('the TUI reloads the models', () => {
  function counting() {
    let reloads = 0
    const tui = fakeContext([], async () => {
      reloads++
      return {}
    })
    return { ...tui, reloads: () => reloads }
  }

  test('once when /borrow opens', async () => {
    const { ctx, reloads } = counting()
    let commands: readonly SlashCommand[] = []
    const { fetchImpl } = stubFetch(() =>
      Response.json({ items: [], next_cursor: null })
    )
    setupCommands(
      {
        ...ctx,
        keymap: { layer: (factory) => (commands = factory().commands) },
      },
      { ...tempDataHome().env, ...ENV },
      fetchImpl,
      async () => undefined
    )

    await commands.find((command) => command.slash.name === 'borrow')?.run()

    expect(reloads()).toBe(1)
  })

  test('once after a notification that can change the model list', async () => {
    const { ctx, reloads } = counting()
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const event = `id: n_1\ndata: ${JSON.stringify({
      type: 'notification',
      notification: {
        id: 'n_1',
        kind: 'share_created',
        title: 'New share',
        created_at: '2026-12-05T10:15:30Z',
      },
    })}\n\n`
    let sent = false
    const { fetchImpl } = stubFetch((request) => {
      const path = new URL(request.url).pathname
      if (path === '/api/notifications')
        return Response.json({ items: [], next_cursor: null })
      if (path === '/api/events')
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent) return new Promise<void>(() => {})
              sent = true
              controller.enqueue(new TextEncoder().encode(event))
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
      return Response.json({})
    })

    const background = startBackground(ctx, env, fetchImpl)
    await waitFor(() => reloads() === 1)
    await Bun.sleep(1_100)
    await background.stop()

    expect(reloads()).toBe(1)
  })
})
