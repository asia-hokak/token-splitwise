import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import type { ReloadResult } from './constants'
import { openSettings } from './settings'
import { readSettings, saveSettings } from './settings-file'
import {
  KEY,
  SESSION,
  fakeContext,
  removeDataHomes,
  stubFetch,
  tempDataHome,
} from './test-support'

const ORIGIN = 'https://splitwise.test'
const NEW_KEY = `${KEY}-new`
const NEW_SESSION = `tss_${SESSION}`
const CREATED = `${KEY}-created`
const SECRETS = [KEY, SESSION, NEW_KEY, NEW_SESSION, CREATED]
const VISIBLE = 'Visible while you type.'
const RLO = String.fromCodePoint(0x202e)

afterEach(removeDataHomes)

function fakeServer({
  down = false,
  create = () =>
    Response.json(
      {
        id: 'key_2',
        name: 'x',
        prefix: CREATED.slice(0, 12),
        created_at: '2026-12-04T00:00:00Z',
        secret: CREATED,
      },
      { status: 201 }
    ),
  revoke = () => new Response(null, { status: 204 }),
}: {
  down?: boolean
  create?: () => Response
  revoke?: () => Response
} = {}) {
  return stubFetch((request) => {
    if (down) throw new TypeError('ECONNREFUSED')
    const path = new URL(request.url).pathname
    const bearer = request.headers.get('Authorization')?.replace('Bearer ', '')
    if (path === '/api/me')
      return bearer === SESSION || bearer === NEW_SESSION
        ? Response.json({
            id: 'u_1',
            handle: `alice${RLO}`,
            display_name: 'Alice',
            created_at: '2026-01-01T00:00:00Z',
          })
        : Response.json({ error: { code: 'unauthorized' } }, { status: 401 })
    if (path === '/v1/models')
      return bearer === KEY || bearer === NEW_KEY
        ? Response.json({ object: 'list', data: [] })
        : Response.json({}, { status: 401 })
    if (path === '/api/auth/logout') return new Response(null, { status: 204 })
    if (path === '/api/me/api-keys' && request.method === 'POST')
      return create()
    if (path.startsWith('/api/me/api-keys/') && request.method === 'DELETE')
      return revoke()
    throw new Error(`unexpected request ${path}`)
  })
}

async function settings(
  answers: (string | boolean | undefined)[],
  options: {
    env?: Record<string, string>
    fetchImpl?: typeof fetch
    result?: ReloadResult | undefined
  } = {}
) {
  const { env = {}, fetchImpl = fakeServer().fetchImpl } = options
  const result: ReloadResult | undefined =
    'result' in options ? options.result : { status: 'no_key', models: 0 }
  const tui = fakeContext([...answers, undefined])
  let applied = 0
  await openSettings(tui.ctx, env, fetchImpl, async () => {
    applied++
    return result
  })
  const everything = JSON.stringify({ shown: tui.shown, toasts: tui.toasts })
  for (const secret of SECRETS) expect(everything).not.toContain(secret)
  return { ...tui, applied: () => applied }
}

function rows(
  shown: { options?: readonly { title: string; description?: string }[] }[]
) {
  return Object.fromEntries(
    (shown[0]?.options ?? []).map((option) => [
      option.title,
      option.description,
    ])
  )
}

describe('the Settings screen', () => {
  test('shows each value masked, with where it comes from', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, {
      url: ORIGIN,
      apiKey: KEY,
      sessionToken: SESSION,
      session: { handle: `alice${RLO}` },
    })

    const { shown } = await settings([], { env })

    expect(shown[0]?.title).toBe('Token Splitwise settings')
    expect(rows(shown)).toEqual({
      Server: `${ORIGIN} · saved in ${path}`,
      'API key': `tsk_test_012… · saved in ${path}`,
      Session: `@alice · saved in ${path}`,
      'Forget saved settings': 'Sign out and delete the settings file',
    })
  })

  test('shortens a settings file in the home directory to ~ so the source fits', async () => {
    const { env } = tempDataHome()
    const home = env.XDG_DATA_HOME
    const inHome = { HOME: home, XDG_DATA_HOME: `${home}/.local/share` }
    saveSettings(inHome, { url: ORIGIN })

    const { shown } = await settings([], { env: inHome })

    expect(rows(shown).Server).toBe(
      `${ORIGIN} · saved in ~/.local/share/token-splitwise/plugin.json`
    )
  })

  test('names the environment and the opencode.json option as sources', async () => {
    const { env } = tempDataHome()
    const tui = fakeContext([undefined])
    await openSettings(
      { ...tui.ctx, options: { serverUrl: ORIGIN } },
      {
        ...env,
        TOKEN_SPLITWISE_SESSION_TOKEN: NEW_SESSION,
        TOKEN_SPLITWISE_API_KEY: KEY.slice(0, 9),
      },
      fakeServer().fetchImpl,
      async () => undefined
    )

    expect(rows(tui.shown)).toEqual({
      Server: `${ORIGIN} · opencode.json option serverUrl`,
      'API key': 'set · from TOKEN_SPLITWISE_API_KEY (environment)',
      Session: 'tss_… · from TOKEN_SPLITWISE_SESSION_TOKEN (environment)',
    })
  })

  test('says "not set" for every value when nothing is configured', async () => {
    const { env } = tempDataHome()
    const { shown, toasts } = await settings([], { env })

    expect(rows(shown)).toEqual({
      Server: 'not set',
      'API key': 'not set',
      Session: 'not set',
    })
    expect(toasts).toEqual([])
  })

  test('a value from the environment cannot be changed here, and says why', async () => {
    const { env } = tempDataHome()
    const { shown } = await settings(['Server'], {
      env: { ...env, TOKEN_SPLITWISE_URL: ORIGIN },
    })

    expect(shown[1]).toEqual({
      kind: 'alert',
      title: 'Server',
      message:
        'TOKEN_SPLITWISE_URL is set in the environment and wins over a saved value. Change it there and restart OpenCode.',
    })
    expect(readSettings(env).settings).toEqual({})
  })
})

describe('Server', () => {
  test('saves the origin of a valid URL and applies it', async () => {
    const { env } = tempDataHome()

    const { toasts, applied } = await settings(
      ['Server', 'http://evil.test', 'Server', ' https://splitwise.test/ '],
      { env }
    )

    expect(toasts.map(({ message, variant }) => [variant, message])).toEqual([
      [
        'error',
        'Server URL must use https (http is allowed only for localhost).',
      ],
      ['info', 'Saved. No API key; models from Token Splitwise are off.'],
    ])
    expect(readSettings(env).settings).toEqual({ url: ORIGIN })
    expect(applied()).toBe(1)
  })

  test('prefills the saved URL, and clearing it removes it', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })

    const { shown } = await settings(
      [
        'Server',
        'Change the server',
        undefined,
        'Server',
        'Clear the saved server',
      ],
      {
        env,
        result: {
          status: 'not_configured',
          models: 0,
          reason: 'no server URL is set',
        },
      }
    )

    expect(shown.find((dialog) => dialog.kind === 'prompt')).toEqual({
      kind: 'prompt',
      title: 'Server URL',
      description: 'For example https://splitwise.example.com.',
      value: ORIGIN,
    })
    expect(readSettings(env).settings).toEqual({})
  })

  test('moving to another server signs out and removes the saved secrets after a confirm', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN, apiKey: KEY, sessionToken: SESSION })
    const { fetchImpl, requests } = fakeServer()

    const { shown } = await settings(
      [
        'Server',
        'Change the server',
        'https://other.test',
        false,
        'Server',
        'Change the server',
        'https://other.test',
        true,
      ],
      { env, fetchImpl }
    )

    expect(shown.filter((dialog) => dialog.kind === 'confirm')[0]).toEqual({
      kind: 'confirm',
      title: 'Change the server',
      message:
        'Changing the server removes the saved API key and session token from this computer, revokes the API key it created, if any, and signs that session out. Continue?',
      danger: true,
    })
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', `${ORIGIN}/api/auth/logout`],
    ])
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(readSettings(env).settings).toEqual({ url: 'https://other.test' })
  })
})

describe('API key', () => {
  test('checks a pasted key with GET /v1/models before saving it', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })
    const { fetchImpl, requests } = fakeServer()

    const { shown, toasts } = await settings(['API key', `  ${NEW_KEY}\n`], {
      env,
      fetchImpl,
      result: { status: 'ready', models: 2 },
    })

    expect(shown[1]).toEqual({
      kind: 'prompt',
      title: 'Paste API key',
      description: `Create one in the dashboard's Settings → API keys. ${VISIBLE}`,
    })
    expect(requests[0]?.url).toBe(`${ORIGIN}/v1/models`)
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${NEW_KEY}`)
    expect(requests[0]?.redirect).toBe('error')
    expect(readSettings(env).settings).toEqual({ url: ORIGIN, apiKey: NEW_KEY })
    expect(toasts).toEqual([
      {
        title: 'Token Splitwise',
        message: 'Saved. Provider updated: 2 models.',
        variant: 'success',
      },
    ])
  })

  test('saves nothing when the server refuses the key', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })

    const { toasts, applied } = await settings(['API key', `${KEY}-refused`], {
      env,
    })

    expect(toasts.map((toast) => toast.message)).toEqual([
      'The server refused this key (HTTP 401). Nothing was saved.',
    ])
    expect(readSettings(env).settings).toEqual({ url: ORIGIN })
    expect(applied()).toBe(0)
  })

  test('refuses something that is not an API key without a request', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })
    const { fetchImpl, requests } = fakeServer()

    const { toasts } = await settings(['API key', NEW_SESSION], {
      env,
      fetchImpl,
    })

    expect(requests).toEqual([])
    expect(toasts.map((toast) => toast.message)).toEqual([
      'API key must be a proxy API key starting with "tsk_"; create one in the dashboard.',
    ])
  })

  test('asks before saving a key it could not check', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })
    const down = fakeServer({ down: true }).fetchImpl

    const { shown } = await settings(['API key', NEW_KEY, false], {
      env,
      fetchImpl: down,
    })
    expect(readSettings(env).settings).toEqual({ url: ORIGIN })
    expect(shown[2]).toEqual({
      kind: 'confirm',
      title: 'Not checked',
      message: `Could not reach the Token Splitwise server at ${ORIGIN}. Save anyway?`,
    })

    await settings(['API key', NEW_KEY, true], { env, fetchImpl: down })
    expect(readSettings(env).settings.apiKey).toBe(NEW_KEY)
  })

  test('needs a server first', async () => {
    const { env } = tempDataHome()

    const { toasts } = await settings(['API key'], { env })

    expect(toasts.map((toast) => toast.message)).toEqual([
      'Set the server first.',
    ])
  })

  test('saves a key for a server from the environment together with that server', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: 'https://old.test', sessionToken: SESSION })

    await settings(['API key', NEW_KEY], {
      env: { ...env, TOKEN_SPLITWISE_URL: `${ORIGIN}/` },
    })

    expect(readSettings(env).settings).toEqual({ url: ORIGIN, apiKey: NEW_KEY })
  })

  test('clears a saved key', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN, apiKey: KEY })

    const { toasts } = await settings(['API key', 'Clear the saved API key'], {
      env,
    })

    expect(readSettings(env).settings).toEqual({ url: ORIGIN })
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Removed the saved API key. No API key; models from Token Splitwise are off.',
    ])
  })
})

describe('Session', () => {
  test('checks a pasted token with GET /api/me and keeps the handle, not an expiry', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })
    const { fetchImpl, requests } = fakeServer()

    const { shown } = await settings(['Session', NEW_SESSION], {
      env,
      fetchImpl,
    })

    expect(shown[1]).toMatchObject({
      kind: 'prompt',
      title: 'Paste session token',
    })
    expect(shown[1]?.description).toEndWith(VISIBLE)
    expect(shown[1]).not.toHaveProperty('value')
    expect(requests[0]?.url).toBe(`${ORIGIN}/api/me`)
    expect(requests[0]?.headers.get('Authorization')).toBe(
      `Bearer ${NEW_SESSION}`
    )
    expect(requests[0]?.redirect).toBe('error')
    expect(readSettings(env).settings).toEqual({
      url: ORIGIN,
      sessionToken: NEW_SESSION,
      session: { handle: 'alice' },
    })
    expect(rows(shown.slice(2)).Session).toStartWith('@alice · saved in ')
  })

  test('saves nothing when the server refuses the token', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })

    const { toasts } = await settings(['Session', `${SESSION}-refused`], {
      env,
    })

    expect(toasts.map((toast) => toast.message)).toEqual([
      'The server refused this session token (HTTP 401). Nothing was saved.',
    ])
    expect(readSettings(env).settings).toEqual({ url: ORIGIN })
  })

  test('refuses an API key pasted as the session token without a request', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { url: ORIGIN })
    const { fetchImpl, requests } = fakeServer()

    const { toasts } = await settings(['Session', KEY], { env, fetchImpl })

    expect(requests).toEqual([])
    expect(toasts[0]?.message).toStartWith(
      'Session token holds a proxy API key; put it in API key'
    )
  })

  test('signing out clears the saved token and tells the server', async () => {
    const { env } = tempDataHome()
    saveSettings(env, {
      url: ORIGIN,
      sessionToken: SESSION,
      session: { handle: 'alice' },
    })
    const { fetchImpl, requests } = fakeServer()

    await settings(['Session', 'Sign out and clear the saved session token'], {
      env,
      fetchImpl,
    })

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', `${ORIGIN}/api/auth/logout`],
    ])
    expect(readSettings(env).settings).toEqual({ url: ORIGIN })
  })
})

describe('Forget saved settings', () => {
  test('signs out, deletes the file and applies, after a confirm', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: ORIGIN, apiKey: KEY, sessionToken: SESSION })
    const { fetchImpl, requests } = fakeServer()

    const { shown, toasts, applied } = await settings(
      ['Forget saved settings', true],
      { env, fetchImpl }
    )

    expect(shown[1]).toEqual({
      kind: 'confirm',
      title: 'Forget saved settings',
      message:
        "Forget the saved server, API key and session token? The API key this computer created is revoked; a pasted one is not, so revoke it in the dashboard's Settings → API keys if this computer should lose access.",
      danger: true,
    })
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', `${ORIGIN}/api/auth/logout`],
    ])
    expect(existsSync(path)).toBe(false)
    expect(applied()).toBe(1)
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Forgot the saved settings. No API key; models from Token Splitwise are off.',
    ])
  })

  test('still forgets when the server cannot be reached', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: ORIGIN, sessionToken: SESSION })

    await settings(['Forget saved settings', true], {
      env,
      fetchImpl: fakeServer({ down: true }).fetchImpl,
    })

    expect(existsSync(path)).toBe(false)
  })

  test('keeps everything when not confirmed', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: ORIGIN, sessionToken: SESSION })
    const { fetchImpl, requests } = fakeServer()

    await settings(['Forget saved settings', false], { env, fetchImpl })

    expect(requests).toEqual([])
    expect(existsSync(path)).toBe(true)
  })
})

describe('after a change', () => {
  test.each([
    [
      undefined,
      'warning',
      "Saved. The server half didn't answer; restart OpenCode to apply it.",
    ],
    [
      {
        status: 'ready',
        models: 0,
        reason: 'GET /v1/models returned HTTP 503',
      },
      'warning',
      'Saved. Provider updated: 0 models (GET /v1/models returned HTTP 503).',
    ],
    [
      { status: 'reload_failed', models: 1 },
      'warning',
      "Saved. The provider wasn't reloaded; it retries within about 30 s.",
    ],
    [
      { status: 'refresh_failed', models: 2 },
      'warning',
      "Saved. Couldn't refresh the models; keeping the 2 you had.",
    ],
    [
      {
        status: 'refresh_failed',
        models: 2,
        reason: 'GET /v1/models returned HTTP 503',
      },
      'warning',
      "Saved. Couldn't refresh the models; keeping the 2 you had (GET /v1/models returned HTTP 503).",
    ],
    [
      { status: 'not_configured', models: 0, reason: 'no server URL is set' },
      'warning',
      'Saved. Token Splitwise is not set up: no server URL is set.',
    ],
  ] as const)(
    'reports %p from the server half',
    async (result, variant, message) => {
      const { env } = tempDataHome()

      const { toasts } = await settings(['Server', ORIGIN], { env, result })

      expect(toasts).toEqual([{ title: 'Token Splitwise', message, variant }])
    }
  )

  test('says why the settings file was ignored when the screen opens', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: ORIGIN })
    chmodSync(path, 0o644)

    const { toasts } = await settings([], { env })

    expect(toasts.map(({ message, variant }) => [variant, message])).toEqual([
      [
        'warning',
        `Ignored the settings file ${path}: other users can read or change it; run "chmod 600 ${path}".`,
      ],
    ])
  })
})

describe('Create an API key for this computer', () => {
  const CREATE = 'Create an API key for this computer'
  const SESSION_ONLY = { url: ORIGIN, sessionToken: SESSION }
  const NOT_REVOKED =
    "Couldn't revoke the key this computer created earlier (it may belong to another account). Revoke it in the dashboard: Settings → API keys."

  test('is offered only with a session and no API key in effect', async () => {
    const { env } = tempDataHome()
    saveSettings(env, SESSION_ONLY)
    expect(rows((await settings([], { env })).shown)[CREATE]).toBe(
      'The key is saved here and never shown'
    )

    saveSettings(env, { ...SESSION_ONLY, apiKey: KEY })
    expect(rows((await settings([], { env })).shown)).not.toHaveProperty(CREATE)

    saveSettings(env, { url: ORIGIN })
    expect(rows((await settings([], { env })).shown)).not.toHaveProperty(CREATE)
  })

  test('creates a key with the session, saves its secret and id, and never shows it', async () => {
    const { env } = tempDataHome()
    saveSettings(env, SESSION_ONLY)
    const { fetchImpl, requests } = fakeServer()
    const name = `OpenCode (${hostname()})`.slice(0, 64)

    const { shown, toasts } = await settings([CREATE, ` ${name} `], {
      env,
      fetchImpl,
      result: { status: 'ready', models: 1 },
    })

    expect(shown[1]).toEqual({
      kind: 'prompt',
      title: 'Name the API key',
      description:
        "It is listed under this name in the dashboard's Settings → API keys.",
      value: name,
    })
    const [post] = requests
    expect([post?.method, post?.url]).toEqual([
      'POST',
      `${ORIGIN}/api/me/api-keys`,
    ])
    expect(post?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(post?.redirect).toBe('error')
    expect(await post?.json()).toEqual({ name })
    expect(readSettings(env).settings).toEqual({
      ...SESSION_ONLY,
      apiKey: CREATED,
      createdKeyId: 'key_2',
    })
    expect(toasts.map((toast) => toast.message)).toEqual([
      `Created and saved the API key "${name}". Provider updated: 1 model.`,
    ])
  })

  test('revokes the key it created earlier when it creates another', async () => {
    const { env } = tempDataHome()
    saveSettings(env, { ...SESSION_ONLY, createdKeyId: 'key_1' })
    const { fetchImpl, requests } = fakeServer()

    await settings([CREATE, 'laptop'], { env, fetchImpl })

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', `${ORIGIN}/api/me/api-keys`],
      ['DELETE', `${ORIGIN}/api/me/api-keys/key_1`],
    ])
    expect(readSettings(env).settings.createdKeyId).toBe('key_2')
  })

  test.each([503, 404])(
    'says when revoking the key it created earlier gets HTTP %i',
    async (status) => {
      const { env } = tempDataHome()
      saveSettings(env, { ...SESSION_ONLY, createdKeyId: 'key_1' })
      const revoke = () => new Response(null, { status })

      const { toasts } = await settings([CREATE, 'laptop'], {
        env,
        fetchImpl: fakeServer({ revoke }).fetchImpl,
        result: { status: 'ready', models: 1 },
      })

      expect(readSettings(env).settings.createdKeyId).toBe('key_2')
      expect(toasts.map((toast) => toast.message)).toEqual([
        `Created and saved the API key "laptop". ${NOT_REVOKED} Provider updated: 1 model.`,
      ])
    }
  )

  test.each([
    [
      409,
      "You already have 25 active API keys. Revoke one in the dashboard's Settings → API keys.",
    ],
    [
      401,
      'Your session expired or was revoked. Paste a new session token under Session.',
    ],
    [400, 'The server rejected the request: name must not be blank'],
  ])('explains HTTP %p and saves nothing', async (status, message) => {
    const { env } = tempDataHome()
    saveSettings(env, SESSION_ONLY)
    const create = () =>
      Response.json(
        {
          error: {
            code: status === 400 ? 'validation_failed' : 'conflict',
            message: 'refused',
            fields: { name: 'must not be blank' },
          },
        },
        { status }
      )

    const { toasts } = await settings([CREATE, 'laptop'], {
      env,
      fetchImpl: fakeServer({ create }).fetchImpl,
    })

    expect(toasts.map((toast) => toast.message)).toEqual([message])
    expect(readSettings(env).settings).toEqual(SESSION_ONLY)
  })

  test.each([['   '], ['x'.repeat(65)]])(
    'refuses the name %p without a request',
    async (name) => {
      const { env } = tempDataHome()
      saveSettings(env, SESSION_ONLY)
      const { fetchImpl, requests } = fakeServer()

      const { toasts } = await settings([CREATE, name], { env, fetchImpl })

      expect(requests).toEqual([])
      expect(toasts.map((toast) => toast.message)).toEqual([
        'The name must be 1 to 64 characters.',
      ])
    }
  )

  test('revokes the new key when it cannot be saved', async () => {
    const { env, path } = tempDataHome()
    mkdirSync(path, { recursive: true })
    writeFileSync(`${path}/keep`, '')
    const { fetchImpl, requests } = fakeServer()

    const { toasts } = await settings([CREATE, 'laptop'], {
      env: {
        ...env,
        TOKEN_SPLITWISE_URL: ORIGIN,
        TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
      },
      fetchImpl,
    })

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', `${ORIGIN}/api/me/api-keys`],
      ['DELETE', `${ORIGIN}/api/me/api-keys/key_2`],
    ])
    expect(toasts.at(-1)?.message).toBe(
      `Couldn't save the new API key to ${path}, so it was revoked.`
    )
  })

  test('Forget revokes the key it created before signing out', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, {
      ...SESSION_ONLY,
      apiKey: CREATED,
      createdKeyId: 'key_2',
    })
    const { fetchImpl, requests } = fakeServer()

    const { toasts } = await settings(['Forget saved settings', true], {
      env,
      fetchImpl,
    })

    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['DELETE', `${ORIGIN}/api/me/api-keys/key_2`],
      ['POST', `${ORIGIN}/api/auth/logout`],
    ])
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
    expect(existsSync(path)).toBe(false)
    expect(toasts.map((toast) => toast.message)).toEqual([
      'Forgot the saved settings. No API key; models from Token Splitwise are off.',
    ])
  })

  test('Forget says when the key it created could not be revoked', async () => {
    const { env, path } = tempDataHome()
    saveSettings(env, { url: ORIGIN, apiKey: CREATED, createdKeyId: 'key_2' })

    const { toasts } = await settings(['Forget saved settings', true], { env })

    expect(existsSync(path)).toBe(false)
    expect(toasts.map((toast) => toast.message)).toEqual([
      `Forgot the saved settings. ${NOT_REVOKED} No API key; models from Token Splitwise are off.`,
    ])
  })

  test('Forget counts HTTP 404 on the revoke as not revoked', async () => {
    const { env } = tempDataHome()
    saveSettings(env, {
      ...SESSION_ONLY,
      apiKey: CREATED,
      createdKeyId: 'key_2',
    })
    const revoke = () => new Response(null, { status: 404 })

    const { toasts } = await settings(['Forget saved settings', true], {
      env,
      fetchImpl: fakeServer({ revoke }).fetchImpl,
    })

    expect(toasts.map((toast) => toast.message)).toEqual([
      `Forgot the saved settings. ${NOT_REVOKED} No API key; models from Token Splitwise are off.`,
    ])
  })
})
