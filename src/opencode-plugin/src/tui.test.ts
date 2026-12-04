import { unwrap } from '@token-splitwise/sdk'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync } from 'node:fs'
import type { Config } from './config'
import { saveSettings, updateSettings } from './settings-file'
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
  runCommand,
  setupCommands,
  startBackground,
} from './tui'

const listBorrow: Command = async (_ui, client) => {
  await unwrap(client.GET('/borrow', {}))
}

afterEach(removeDataHomes)

describe('setupCommands', () => {
  test('registers /borrow, /lend and /splitwise as slash commands', () => {
    const { ctx } = fakeContext()
    let commands: readonly SlashCommand[] = []
    setupCommands(
      {
        ...ctx,
        keymap: { layer: (factory) => (commands = factory().commands) },
      },
      ENV,
      fetch
    )

    expect(commands.map((command) => command.slash.name)).toEqual([
      'borrow',
      'lend',
      'splitwise',
    ])
    expect(plugin.id).toBe('token-splitwise')
  })
})

describe('runCommand', () => {
  test('shows one error toast and makes no request when the server URL is missing', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ items: [] })
    )

    await runCommand(ctx, {}, fetchImpl, listBorrow)

    expect(requests).toHaveLength(0)
    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message:
          'Token Splitwise is not configured: TOKEN_SPLITWISE_URL is not set.',
        variant: 'error',
      },
    ])
  })

  test('asks for a session token when only the proxy key is set', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({ items: [] })
    )

    await runCommand(
      ctx,
      { TOKEN_SPLITWISE_URL: ENV.TOKEN_SPLITWISE_URL },
      fetchImpl,
      listBorrow
    )

    expect(requests).toHaveLength(0)
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Set TOKEN_SPLITWISE_SESSION_TOKEN to a session token from Settings → API keys → Connect OpenCode in the dashboard (or see docs/install.md), then restart OpenCode.',
    ])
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
    const { ctx, toasts } = fakeContext()
    const { env, path } = tempDataHome()
    saveSettings(env, { url: 'https://saved.test', sessionToken: SESSION })
    chmodSync(path, 0o640)

    await runCommand(ctx, env, fetch, listBorrow)

    expect(toasts.map((toast) => toast.message)).toEqual([
      `Token Splitwise is not configured: TOKEN_SPLITWISE_URL is not set. Ignored the settings file ${path}: other users can read or change it; run "chmod 600 ${path}".`,
    ])
  })

  test('names the server origin when it cannot be reached', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl } = stubFetch(() => {
      throw new TypeError('ECONNREFUSED')
    })

    await runCommand(ctx, ENV, fetchImpl, listBorrow)

    expect(toasts.map((toast) => toast.message)).toEqual([
      'Could not reach the Token Splitwise server at https://splitwise.test.',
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
      'Your Token Splitwise session is invalid or has expired. Get a new session token from Settings → API keys → Connect OpenCode in the dashboard (or see docs/install.md) and update TOKEN_SPLITWISE_SESSION_TOKEN, then restart OpenCode.',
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
          "The server refused TOKEN_SPLITWISE_API_KEY (HTTP 401). Create a key in the dashboard's Settings → API keys, set it, then restart OpenCode.",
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
          "Token Splitwise couldn't reach https://splitwise.test to load its models. Check TOKEN_SPLITWISE_URL and that the server is running, then restart OpenCode.",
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
          'To use models shared with you, set TOKEN_SPLITWISE_API_KEY (dashboard Settings → API keys) and restart OpenCode.',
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
    process.env.TOKEN_SPLITWISE_API_KEY = KEY
    process.env.XDG_DATA_HOME = tempDataHome().env.XDG_DATA_HOME
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(fetchImpl)
    try {
      const dispose = plugin.setup({
        ...ctx,
        options: { serverUrl: 'https://splitwise.test' },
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
    updateSettings(env, { url: 'https://b.test', sessionToken: OTHER_SESSION })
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
    stored.set('notifier', { lastEventId: 'n5', seenIds: ['n4', 'n5'] })
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://a.test', sessionToken: SESSION })
    const server = fakeServer()

    const background = startBackground(ctx, env, server.fetchImpl)
    await waitFor(() => server.streams().length === 1)
    await background.restart()
    await waitFor(() => server.streams().length === 2)
    updateSettings(env, { sessionToken: OTHER_SESSION })
    await background.restart()
    await waitFor(() => server.streams().length === 3)
    await background.stop()

    expect(
      server.streams().map((request) => request.headers.get('Last-Event-ID'))
    ).toEqual(['n5', 'n5', null])
    expect(stored.get('notifier')).toEqual({})
    expect(
      server.requests.filter((request) =>
        request.url.includes('/api/notifications')
      )
    ).toHaveLength(1)
  })

  test('a failed restart does not block the next one', async () => {
    const { ctx } = fakeContext()
    let failSave = true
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
    updateSettings(env, { sessionToken: OTHER_SESSION })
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
        'Token Splitwise notifications are off: set TOKEN_SPLITWISE_SESSION_TOKEN to a session token from Settings → API keys → Connect OpenCode in the dashboard (or see docs/install.md).',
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
    updateSettings(env, { apiKey: KEY })
    await background.restart()
    await waitFor(() => toasts.length === 2)
    await background.stop()

    expect(toasts.map(({ message, variant }) => [variant, message])).toEqual([
      [
        'info',
        'To use models shared with you, set TOKEN_SPLITWISE_API_KEY (dashboard Settings → API keys) and restart OpenCode.',
      ],
      [
        'warning',
        "The server refused TOKEN_SPLITWISE_API_KEY (HTTP 401). Create a key in the dashboard's Settings → API keys, set it, then restart OpenCode.",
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
