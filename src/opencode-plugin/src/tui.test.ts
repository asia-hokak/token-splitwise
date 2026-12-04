import { unwrap } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import type { Config } from './config'
import { ENV, KEY, SESSION, fakeContext, stubFetch } from './test-support'
import plugin, {
  type Command,
  type SlashCommand,
  runCommand,
  setupCommands,
  warnIfProxyKeyRefused,
} from './tui'

const listBorrow: Command = async (_ui, client) => {
  await unwrap(client.GET('/borrow', {}))
}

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

describe('warnIfProxyKeyRefused', () => {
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

    await warnIfProxyKeyRefused(ctx.ui, CONFIG, fetchImpl)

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

    await warnIfProxyKeyRefused(ctx.ui, CONFIG, fetchImpl)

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

    await warnIfProxyKeyRefused(ctx.ui, CONFIG, fetchImpl)

    expect(requests).toHaveLength(1)
    expect(toasts).toEqual([])
  })

  test('makes no request when no key is configured', async () => {
    const { ctx, toasts } = fakeContext()
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({}, { status: 401 })
    )

    await warnIfProxyKeyRefused(
      ctx.ui,
      { ...CONFIG, apiKey: undefined },
      fetchImpl
    )

    expect(requests).toHaveLength(0)
    expect(toasts).toEqual([])
  })
})
