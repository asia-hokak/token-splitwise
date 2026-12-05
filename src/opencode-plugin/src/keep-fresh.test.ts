import { describe, expect, test } from 'bun:test'
import { createApiClient } from './config'
import { startKeepFresh } from './keep-fresh'
import { type Login, rememberLogin } from './logins'
import { KEY, SESSION, fakeContext, stubFetch, waitFor } from './test-support'

const ORIGIN = 'https://splitwise.test'
const OTHER = 'https://other.test'
// Opaque to keep-fresh: tui.ts passes a hash of the server and the session token.
const OWNER = 'owner-alice'
const OTHER_OWNER = 'owner-bob'
const config = {
  apiBaseUrl: `${ORIGIN}/api`,
  proxyBaseUrl: `${ORIGIN}/v1`,
  sessionToken: SESSION,
  apiKey: undefined,
}
const EXPIRES = Date.now() + 3_600_000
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
  owner: OWNER,
  provider: 'p-codex',
  credential: 'cred_codex',
  expires: EXPIRES - 3_600_000,
  ...extra,
})

function setup(
  logins: Login[],
  credentials: () => unknown,
  respond: (request: Request) => Response = () =>
    Response.json({ id: 'p-codex' }),
  owner = OWNER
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
    owner,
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
      credential_expires_at: new Date(EXPIRES).toISOString(),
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

  test('never sends a credential that stopped being a ChatGPT sign-in, and resumes when it is one again', async () => {
    const renewed = `${KEY}-renewed`
    // OpenCode's chatgpt plugin rewrites a chatgpt-browser login to token sharing under the same id.
    for (const changed of [
      { methodID: 'chatgpt-token-sharing' },
      { type: 'key', key: KEY },
    ]) {
      let value: object = {}
      const run = setup([login({ expires: EXPIRES })], () => [codex(value)])

      await waitFor(() => run.waits.length >= 1)
      value = { ...changed, access: renewed }
      await waitFor(() => run.waits.length >= 3)
      expect(run.requests).toEqual([])

      value = { access: renewed }
      await waitFor(() => run.requests.length >= 1)
      await run.stop()
      expect(await run.requests[0]?.json()).toMatchObject({
        credential: renewed,
      })
    }
  })

  test('never sends a renewed token that has already expired, and sends the next one OpenCode renews', async () => {
    const renewed = `${KEY}-renewed`
    let value: object = { access: renewed, expires: Date.now() - 60_000 }
    const run = setup([login()], () => [codex(value)])

    await waitFor(() => run.waits.length >= 3)
    expect(run.requests).toEqual([])
    expect(run.saved()).toEqual([login()])

    value = { access: renewed }
    await waitFor(() => run.requests.length >= 1)
    await run.stop()
    expect(await run.requests[0]?.json()).toMatchObject({
      credential: renewed,
      credential_expires_at: new Date(EXPIRES).toISOString(),
    })
    expect(run.waits.slice(0, 3)).toEqual([60_000, 60_000, 60_000])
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

  test("a provider the server no longer has drops its owner's login", async () => {
    const run = setup(
      [login()],
      () => [codex()],
      () => Response.json({ error: { code: 'not_found' } }, { status: 404 })
    )

    await waitFor(() => run.saved().length === 0)
    await run.stop()
  })

  test('another account on the same server never drops a login, and its owner still sends the renewal', async () => {
    const notFound = () =>
      Response.json({ error: { code: 'not_found' } }, { status: 404 })
    const asBob = setup([login()], () => [codex()], notFound, OTHER_OWNER)

    await waitFor(() => asBob.waits.length >= 3)
    await asBob.stop()
    expect(asBob.requests.length).toBeLessThanOrEqual(1)
    expect(asBob.saved()).toEqual([login()])

    const renewed = EXPIRES + 3_600_000
    const asAlice = setup(asBob.saved(), () => [
      codex({ access: `${KEY}-renewed`, expires: renewed }),
    ])
    await waitFor(() => asAlice.waits.length >= 3)
    await asAlice.stop()

    expect(asAlice.requests).toHaveLength(1)
    expect(await asAlice.requests[0]?.json()).toMatchObject({
      credential: `${KEY}-renewed`,
    })
    expect(asAlice.saved()).toEqual([login({ expires: renewed })])
  })

  // Saved before logins carried an owner, or under a session the account has since replaced.
  test.each([
    [
      'without an owner',
      {
        origin: ORIGIN,
        provider: 'p-codex',
        credential: 'cred_codex',
        expires: EXPIRES - 3_600_000,
      },
    ],
    ['of an earlier session', login({ owner: 'owner-old-session' })],
  ])(
    'a login %s is kept on a 404 and adopted once the server accepts it',
    async (_, unconfirmed: Login) => {
      const notFound = () =>
        Response.json({ error: { code: 'not_found' } }, { status: 404 })
      const refused = setup([unconfirmed], () => [codex()], notFound)

      await waitFor(() => refused.waits.length >= 3)
      await refused.stop()
      expect(refused.requests).toHaveLength(1)
      expect(refused.saved()).toEqual([unconfirmed])

      const accepted = setup(refused.saved(), () => [codex()])
      await waitFor(() => accepted.waits.length >= 3)
      await accepted.stop()

      expect(accepted.requests).toHaveLength(1)
      expect(accepted.saved()).toEqual([login({ expires: EXPIRES })])
    }
  )

  test('backs off a failing login and a failing credential list, and never logs a token', async () => {
    const logged: unknown[] = []
    const debug = console.debug
    console.debug = (...args) => void logged.push(args)
    let calls = 0
    const patchedAt: number[] = []
    const run = setup(
      [login()],
      () => {
        calls++
        if (calls === 3) throw new Error(`no list ${ACCESS}`)
        return [codex()]
      },
      () => {
        patchedAt.push(calls)
        return Response.json(
          { error: { code: 'internal', message: `failed ${ACCESS}` } },
          { status: 500 }
        )
      }
    )

    await waitFor(() => patchedAt.length >= 3)
    await run.stop()
    console.debug = debug

    // The login waits 2, 4, then 8 polls; only the failed list stretches the poll itself.
    expect(patchedAt.slice(0, 3)).toEqual([1, 4, 8])
    expect(run.waits.slice(0, 4)).toEqual([60_000, 60_000, 120_000, 60_000])
    expect(JSON.stringify(logged)).not.toContain(KEY)
  })

  test.each([
    ['answers 500', () => Response.json({}, { status: 500 })],
    [
      'never answers',
      () => {
        throw new TypeError('fetch failed')
      },
    ],
  ])(
    'a login whose provider %s never holds back another login',
    async (_, failing: () => Response) => {
      const debug = console.debug
      console.debug = () => {}
      let polls = 0
      let renewed = EXPIRES
      const goodAt: number[] = []
      const run = setup(
        [
          login({ provider: 'p-bad', credential: 'cred_bad' }),
          login({ provider: 'p-good' }),
        ],
        () => {
          polls++
          return [
            { ...codex({ access: `${KEY}-bad` }), id: 'cred_bad' },
            codex({ access: `${KEY}-good-${renewed}`, expires: renewed }),
          ]
        },
        (request) => {
          if (request.url.endsWith('/p-bad')) return failing()
          goodAt.push(polls)
          return Response.json({ id: 'p-good' })
        }
      )
      try {
        await waitFor(() => goodAt.length >= 1)
        const renewedAt = polls
        renewed += 3_600_000
        await waitFor(() => goodAt.length >= 2)

        expect(goodAt[0]).toBe(1)
        expect(goodAt[1]).toBeLessThanOrEqual(renewedAt + 1)
        expect(run.waits.every((ms) => ms === 60_000)).toBe(true)
      } finally {
        await run.stop()
        console.debug = debug
      }
    }
  )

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
