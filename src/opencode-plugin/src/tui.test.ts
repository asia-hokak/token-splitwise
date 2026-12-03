import { unwrap } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { ENV, SESSION, fakeContext, stubFetch } from './test-support'
import plugin, {
  type Command,
  type SlashCommand,
  runCommand,
  setupCommands,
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
