import { describe, expect, test } from 'bun:test'
import { createApiClient } from './config'
import { type Login, rememberLogin, startKeepFresh } from './keep-fresh'
import { KEY, SESSION, fakeContext, stubFetch, waitFor } from './test-support'

const ORIGIN = 'https://splitwise.test'
const OTHER = 'https://other.test'
const config = {
  apiBaseUrl: `${ORIGIN}/api`,
  proxyBaseUrl: `${ORIGIN}/v1`,
  sessionToken: SESSION,
  apiKey: undefined,
}
const EXPIRES = Date.parse('2026-12-05T00:00:00Z')
const ACCESS = `${KEY}-access`
const REFRESH = `${KEY}-refresh`
const ACCOUNT = `${KEY}-account`

const codex = (value: object = {}) => ({
  id: 'cred_codex',
  integrationID: 'openai',
  label: 'ChatGPT',
  active: true,
  value: {
    type: 'oauth',
    methodID: 'chatgpt-browser',
    access: ACCESS,
    refresh: REFRESH,
    expires: EXPIRES,
    metadata: { accountID: ACCOUNT, email: 'bob@example.test' },
    ...value,
  },
})
const login = (extra: Partial<Login> = {}): Login => ({
  origin: ORIGIN,
  provider: 'p-codex',
  credential: 'cred_codex',
  expires: EXPIRES - 3_600_000,
  ...extra,
})

function setup(
  logins: Login[],
  credentials: () => unknown,
  respond: (request: Request) => Response = () =>
    Response.json({ id: 'p-codex' })
) {
  const fake = fakeContext()
  fake.stored.set('keep-fresh', { logins })
  const { fetchImpl, requests } = stubFetch(respond)
  const controller = new AbortController()
  const waits: number[] = []
  let lists = 0
  const stopped = startKeepFresh({
    client: createApiClient(config, fetchImpl),
    origin: ORIGIN,
    opencode: {
      credential: {
        list: async () => {
          lists++
          return credentials()
        },
      },
    },
    storage: fake.ctx.storage,
    signal: controller.signal,
    sleep: async (ms) => {
      waits.push(ms)
      await Bun.sleep(1)
    },
  })
  const saved = () =>
    (fake.stored.get('keep-fresh') as { logins: Login[] }).logins
  const stop = async () => {
    controller.abort()
    await stopped
  }
  return { requests, waits, saved, stop, lists: () => lists }
}

describe('Codex keep-fresh', () => {
  test('replaces a registered Codex token when OpenCode renewed it, once', async () => {
    const run = setup([login()], () => [codex()])

    await waitFor(() => run.waits.length >= 3)
    await run.stop()

    expect(run.requests).toHaveLength(1)
    const [patch] = run.requests
    expect(patch?.method).toBe('PATCH')
    expect(new URL(patch?.url ?? '').pathname).toBe('/api/providers/p-codex')
    expect(await patch?.json()).toEqual({
      credential: ACCESS,
      credential_expires_at: '2026-12-05T00:00:00.000Z',
      credential_account_id: ACCOUNT,
    })
    expect(run.saved()).toEqual([login({ expires: EXPIRES })])
    expect(run.waits.slice(0, 3)).toEqual([60_000, 60_000, 60_000])
  })

  test('sends a new access token even when the expiry stayed the same', async () => {
    let access = ACCESS
    const run = setup([login({ expires: EXPIRES })], () => [codex({ access })])

    await waitFor(() => run.waits.length >= 1)
    access = `${KEY}-renewed`
    await waitFor(() => run.requests.length >= 1)
    await run.stop()
    expect(await run.requests[0]?.json()).toMatchObject({
      credential: `${KEY}-renewed`,
    })
  })

  test('leaves alone logins of another server, unchanged ones and credentials OpenCode no longer has', async () => {
    const run = setup(
      [
        login({ origin: OTHER }),
        login({ provider: 'p-same', expires: EXPIRES }),
        login({ provider: 'p-gone', credential: 'cred_gone' }),
      ],
      () => [codex()]
    )

    await waitFor(() => run.waits.length >= 2)
    await run.stop()

    expect(run.requests).toEqual([])
    expect(run.saved()).toHaveLength(3)
  })

  test('a provider the server no longer has drops its login', async () => {
    const run = setup(
      [login()],
      () => [codex()],
      () => Response.json({ error: { code: 'not_found' } }, { status: 404 })
    )

    await waitFor(() => run.saved().length === 0)
    await run.stop()
  })

  test('backs off while the server or OpenCode fails, and never logs a token', async () => {
    const logged: unknown[] = []
    const debug = console.debug
    console.debug = (...args) => void logged.push(args)
    let calls = 0
    const run = setup(
      [login()],
      () => {
        calls++
        if (calls === 3) throw new Error(`no list ${ACCESS}`)
        return [codex()]
      },
      () =>
        Response.json(
          { error: { code: 'internal', message: `failed ${ACCESS}` } },
          { status: 500 }
        )
    )

    await waitFor(() => run.waits.length >= 4)
    await run.stop()
    console.debug = debug

    expect(run.waits.slice(0, 4)).toEqual([120_000, 240_000, 480_000, 960_000])
    expect(JSON.stringify(logged)).not.toContain(KEY)
  })

  test('stops on abort, and reads only the credential list from OpenCode', async () => {
    const run = setup([login()], () => [codex()])

    await waitFor(() => run.lists() >= 1)
    await run.stop()
    const lists = run.lists()
    await Bun.sleep(10)

    expect(run.lists()).toBe(lists)
  })

  test('rememberLogin replaces the login of the same provider on the same server', async () => {
    const { ctx, stored } = fakeContext()

    await rememberLogin(ctx.storage, login({ origin: OTHER }))
    await rememberLogin(ctx.storage, login())
    await rememberLogin(ctx.storage, login({ credential: 'cred_new' }))

    expect(stored.get('keep-fresh')).toEqual({
      logins: [login({ origin: OTHER }), login({ credential: 'cred_new' })],
    })
  })
})
