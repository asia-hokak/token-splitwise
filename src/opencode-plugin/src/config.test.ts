import { describe, expect, test } from 'bun:test'
import {
  type Config,
  type ConfigResult,
  type Env,
  createApiClient,
  loadConfig,
} from './config'
import { KEY, SESSION, stubFetch } from './test-support'

function configured(result: ConfigResult): Config {
  if (result.status !== 'configured')
    throw new Error(`expected configured, got: ${result.reason}`)
  return result.config
}

function reason(result: ConfigResult): string {
  if (result.status !== 'not_configured')
    throw new Error('expected not_configured')
  return result.reason
}

describe('loadConfig', () => {
  test('derives /api and /v1 from the server origin', () => {
    const config = configured(
      loadConfig(
        {},
        {
          TOKEN_SPLITWISE_URL: 'https://splitwise.example.com/',
          TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
          TOKEN_SPLITWISE_API_KEY: KEY,
        }
      )
    )
    expect(config).toEqual({
      apiBaseUrl: 'https://splitwise.example.com/api',
      proxyBaseUrl: 'https://splitwise.example.com/v1',
      sessionToken: SESSION,
      apiKey: KEY,
    })
  })

  test('keeps a non-default port and leaves secrets unset when absent', () => {
    const config = configured(
      loadConfig({}, { TOKEN_SPLITWISE_URL: 'http://127.0.0.1:8080' })
    )
    expect(config.proxyBaseUrl).toBe('http://127.0.0.1:8080/v1')
    expect(config.sessionToken).toBeUndefined()
    expect(config.apiKey).toBeUndefined()
  })

  test.each([
    ['http://localhost:8080', 'http://localhost:8080'],
    ['http://127.0.0.1', 'http://127.0.0.1'],
    ['http://127.1.2.3:9000/', 'http://127.1.2.3:9000'],
    ['http://[::1]:8080', 'http://[::1]:8080'],
    ['https://192.168.1.20', 'https://192.168.1.20'],
    [
      'https://splitwise.example.com:8443',
      'https://splitwise.example.com:8443',
    ],
  ])('accepts %p (http only on loopback)', (url, origin) => {
    expect(
      configured(loadConfig({}, { TOKEN_SPLITWISE_URL: url })).proxyBaseUrl
    ).toBe(`${origin}/v1`)
  })

  test('falls back to the serverUrl option, and the environment wins over it', () => {
    expect(
      configured(loadConfig({ serverUrl: 'https://option.test' }, {}))
        .apiBaseUrl
    ).toBe('https://option.test/api')
    const both = loadConfig(
      { serverUrl: 'https://option.test' },
      { TOKEN_SPLITWISE_URL: 'https://env.test' }
    )
    expect(configured(both).apiBaseUrl).toBe('https://env.test/api')
  })

  test('is not configured without a URL, including an empty one', () => {
    expect(reason(loadConfig({}, {}))).toBe('no server URL is set')
    expect(reason(loadConfig({}, { TOKEN_SPLITWISE_URL: '' }))).toBe(
      'no server URL is set'
    )
  })

  test.each([
    ['not-a-url', 'is not a valid URL'],
    [
      'ftp://splitwise.test',
      'must use https (http is allowed only for localhost)',
    ],
    ['javascript:alert(1)', 'must use https'],
    ['http://splitwise.example.com', 'must use https'],
    ['http://192.168.1.20:8080', 'must use https'],
    ['http://10.0.0.1', 'must use https'],
    ['http://127.0.0.1.nip.io', 'must use https'],
    ['http://localhost.example.com', 'must use https'],
    ['https://user:hunter2@splitwise.test', 'must not contain credentials'],
    [
      'https://splitwise.test/?token=abc',
      'must not contain a query or fragment',
    ],
    ['https://splitwise.test/#x', 'must not contain a query or fragment'],
    ['https://splitwise.test/api', 'without a path'],
  ])('rejects TOKEN_SPLITWISE_URL=%p', (url, expected) => {
    const message = reason(loadConfig({}, { TOKEN_SPLITWISE_URL: url }))
    expect(message).toStartWith('TOKEN_SPLITWISE_URL ')
    expect(message).toContain(expected)
    expect(message).not.toContain('hunter2')
    expect(message).not.toContain('abc')
  })

  test('rejects a non-string serverUrl option', () => {
    expect(reason(loadConfig({ serverUrl: 8080 }, {}))).toBe(
      'option serverUrl must be a string'
    )
  })

  test('rejects an API key without the tsk_ prefix and never echoes it', () => {
    const message = reason(
      loadConfig(
        {},
        {
          TOKEN_SPLITWISE_URL: 'https://api.test',
          TOKEN_SPLITWISE_API_KEY: 'sk-real-looking-1234',
        }
      )
    )
    expect(message).toContain(
      'TOKEN_SPLITWISE_API_KEY must be a proxy API key starting with "tsk_"'
    )
    expect(message).not.toContain('sk-real-looking-1234')
  })

  test('rejects secrets containing whitespace or control characters', () => {
    const env = { TOKEN_SPLITWISE_URL: 'https://api.test' }
    expect(
      reason(
        loadConfig({}, { ...env, TOKEN_SPLITWISE_API_KEY: `${KEY}\nX-Evil: 1` })
      )
    ).toContain('TOKEN_SPLITWISE_API_KEY')
    expect(
      reason(
        loadConfig({}, { ...env, TOKEN_SPLITWISE_SESSION_TOKEN: 'two words' })
      )
    ).toContain('TOKEN_SPLITWISE_SESSION_TOKEN')
  })

  test('rejects a proxy key placed in the session token variable without echoing it', () => {
    const message = reason(
      loadConfig(
        {},
        {
          TOKEN_SPLITWISE_URL: 'https://api.test',
          TOKEN_SPLITWISE_SESSION_TOKEN: KEY,
        }
      )
    )
    expect(message).toBe(
      'TOKEN_SPLITWISE_SESSION_TOKEN holds a proxy API key; put it in TOKEN_SPLITWISE_API_KEY and set a session token from Settings → API keys → Connect OpenCode in the dashboard (or see docs/install.md) instead'
    )
    expect(message).not.toContain(KEY)
  })

  test.each(['apiKey', 'sessionToken', 'token'])(
    'refuses the secret-looking option %p instead of using it',
    (option) => {
      const message = reason(
        loadConfig(
          { [option]: KEY },
          { TOKEN_SPLITWISE_URL: 'https://api.test' }
        )
      )
      expect(message).toContain(`unknown plugin option "${option}"`)
      expect(message).toContain('never read from opencode.json')
      expect(message).not.toContain(KEY)
    }
  )

  test('refuses the retired dashboardUrl option', () => {
    expect(
      reason(
        loadConfig(
          { dashboardUrl: 'https://dash.test' },
          { TOKEN_SPLITWISE_URL: 'https://api.test' }
        )
      )
    ).toBe(
      'unknown plugin option "dashboardUrl" (supported: serverUrl; the session token and API key are never read from opencode.json: set them in /splitwise → Settings or the environment)'
    )
  })
})

describe('loadConfig with saved settings', () => {
  const SAVED = {
    url: 'https://saved.test',
    apiKey: `${KEY}-saved`,
    sessionToken: 'saved-session-placeholder',
  }
  const ENV_KEY = `${KEY}-env`

  test.each<[string, Env, Record<string, unknown>, [string, string, string]]>([
    [
      'saved only',
      {},
      {},
      ['https://saved.test', SAVED.apiKey, SAVED.sessionToken],
    ],
    [
      'env secrets over saved ones for the same server',
      {
        TOKEN_SPLITWISE_API_KEY: ENV_KEY,
        TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
      },
      {},
      ['https://saved.test', ENV_KEY, SESSION],
    ],
    [
      'env URL equal to the saved one keeps the saved secrets',
      { TOKEN_SPLITWISE_URL: 'https://saved.test/' },
      { serverUrl: 'https://option.test' },
      ['https://saved.test', SAVED.apiKey, SAVED.sessionToken],
    ],
    [
      'saved URL over the option',
      {},
      { serverUrl: 'https://option.test' },
      ['https://saved.test', SAVED.apiKey, SAVED.sessionToken],
    ],
  ])('%s', (_name, env, options, [origin, apiKey, sessionToken]) => {
    const result = loadConfig(options, env, SAVED)
    expect(configured(result)).toEqual({
      apiBaseUrl: `${origin}/api`,
      proxyBaseUrl: `${origin}/v1`,
      apiKey,
      sessionToken,
    })
    if (result.status !== 'configured') throw new Error('unreachable')
    expect(result.notice).toBeUndefined()
  })

  test('uses the option URL, and no secrets, without saved settings', () => {
    expect(
      configured(loadConfig({ serverUrl: 'https://option.test' }, {}))
    ).toEqual({
      apiBaseUrl: 'https://option.test/api',
      proxyBaseUrl: 'https://option.test/v1',
      apiKey: undefined,
      sessionToken: undefined,
    })
  })

  test('ignores saved secrets, and says why, when the URL in effect is another server', () => {
    const result = loadConfig(
      {},
      { TOKEN_SPLITWISE_URL: 'https://env.test' },
      SAVED
    )
    const config = configured(result)
    expect(config.apiBaseUrl).toBe('https://env.test/api')
    expect(config.apiKey).toBeUndefined()
    expect(config.sessionToken).toBeUndefined()
    if (result.status !== 'configured') throw new Error('unreachable')
    expect(result.notice).toBe(
      'The saved credentials were not used: they were saved for https://saved.test, and the server in effect is https://env.test (from TOKEN_SPLITWISE_URL)'
    )
  })

  test('ignores saved secrets saved without a URL', () => {
    const result = loadConfig(
      { serverUrl: 'https://option.test' },
      {},
      { apiKey: SAVED.apiKey }
    )
    expect(configured(result).apiKey).toBeUndefined()
    if (result.status !== 'configured') throw new Error('unreachable')
    expect(result.notice).toContain('they were saved for no server URL')
  })

  test('gives no notice when the environment supplies both secrets anyway', () => {
    const result = loadConfig(
      {},
      {
        TOKEN_SPLITWISE_URL: 'https://env.test',
        TOKEN_SPLITWISE_API_KEY: ENV_KEY,
        TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
      },
      SAVED
    )
    if (result.status !== 'configured') throw new Error('expected configured')
    expect(result.notice).toBeUndefined()
  })

  test.each([
    [
      { url: 'http://saved.example.com' },
      'the saved server URL must use https',
    ],
    [
      { url: 'https://saved.test/api' },
      'the saved server URL must be a server origin',
    ],
    [
      { url: 'https://saved.test', apiKey: 'sk-not-a-proxy-key' },
      'the saved API key must be a proxy API key starting with "tsk_"',
    ],
    [
      { url: 'https://saved.test', apiKey: `${ENV_KEY}\nX-Evil: 1` },
      'the saved API key must be',
    ],
    [
      { url: 'https://saved.test', sessionToken: 'two words' },
      'the saved session token must be a single bearer token',
    ],
    [
      { url: 'https://saved.test', sessionToken: ENV_KEY },
      'the saved session token holds a proxy API key',
    ],
  ])('validates saved values like env values: %p', (saved, expected) => {
    const message = reason(loadConfig({}, {}, saved))
    expect(message).toStartWith(expected)
    expect(message).not.toContain(ENV_KEY)
    expect(message).not.toContain('sk-not-a-proxy-key')
  })

  test('does not validate saved secrets it does not use', () => {
    const result = loadConfig(
      {},
      { TOKEN_SPLITWISE_URL: 'https://env.test' },
      { url: 'https://saved.test', apiKey: 'not-a-key' }
    )
    expect(configured(result).apiKey).toBeUndefined()
  })
})

describe('loadConfig env secrets and where the URL comes from', () => {
  const OPTION = { serverUrl: 'https://option.test' }
  const SECRETS = {
    TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
    TOKEN_SPLITWISE_API_KEY: KEY,
  }

  test.each<[string, Env, Record<string, unknown>, string | undefined]>([
    ['env URL', { TOKEN_SPLITWISE_URL: 'https://env.test' }, {}, undefined],
    ['saved URL', {}, {}, 'https://saved.test'],
    [
      'env URL over the option',
      { TOKEN_SPLITWISE_URL: 'https://env.test' },
      OPTION,
      undefined,
    ],
    ['saved URL over the option', {}, OPTION, 'https://saved.test'],
  ])('uses env secrets with the %s', (_name, env, options, savedUrl) => {
    const result = loadConfig(
      options,
      { ...env, ...SECRETS },
      savedUrl === undefined ? {} : { url: savedUrl }
    )
    expect(configured(result)).toMatchObject({
      sessionToken: SESSION,
      apiKey: KEY,
    })
    if (result.status !== 'configured') throw new Error('unreachable')
    expect(result.notice).toBeUndefined()
  })

  test.each<[keyof typeof SECRETS, 'sessionToken' | 'apiKey']>([
    ['TOKEN_SPLITWISE_SESSION_TOKEN', 'sessionToken'],
    ['TOKEN_SPLITWISE_API_KEY', 'apiKey'],
  ])(
    'does not send %s to a URL from the serverUrl option, and says why',
    (name, field) => {
      const result = loadConfig(OPTION, { [name]: SECRETS[name] })
      const config = configured(result)
      expect(config.apiBaseUrl).toBe('https://option.test/api')
      expect(config[field]).toBeUndefined()
      if (result.status !== 'configured') throw new Error('unreachable')
      expect(result.notice).toBe(
        `${name} was not used: the server URL comes from the serverUrl option in opencode.json; set TOKEN_SPLITWISE_URL too`
      )
      expect(result.notice).not.toContain(SECRETS[name])
    }
  )

  test('names both env secrets, and any dropped saved ones, in one notice', () => {
    const result = loadConfig(OPTION, SECRETS, { apiKey: `${KEY}-saved` })
    expect(configured(result)).toMatchObject({
      sessionToken: undefined,
      apiKey: undefined,
    })
    if (result.status !== 'configured') throw new Error('unreachable')
    expect(result.notice).toBe(
      'The saved credentials were not used: they were saved for no server URL, and the server in effect is https://option.test (from option serverUrl). ' +
        'TOKEN_SPLITWISE_SESSION_TOKEN and TOKEN_SPLITWISE_API_KEY were not used: the server URL comes from the serverUrl option in opencode.json; set TOKEN_SPLITWISE_URL too'
    )
  })
})

describe('createApiClient', () => {
  test('calls <server>/api with the session token as a bearer', async () => {
    const config = configured(
      loadConfig(
        {},
        {
          TOKEN_SPLITWISE_URL: 'https://api.test',
          TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
        }
      )
    )
    const { fetchImpl, requests } = stubFetch(() =>
      Response.json({
        id: 'u_1',
        handle: 'alice',
        display_name: 'Alice',
        created_at: '2026-01-01T00:00:00Z',
      })
    )
    await createApiClient(config, fetchImpl).GET('/me')
    expect(requests[0]?.url).toBe('https://api.test/api/me')
    expect(requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
  })
})
