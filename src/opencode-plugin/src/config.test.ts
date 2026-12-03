import { describe, expect, test } from 'bun:test'
import {
  type Config,
  type ConfigResult,
  createApiClient,
  loadConfig,
} from './config'

// Synthetic placeholders, not credentials.
const KEY = 'tsk_test_0123456789abcdef'
const SESSION = 'test-session-placeholder'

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
  test('derives /api, /v1 and the dashboard from the server origin', () => {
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
      dashboardUrl: 'https://splitwise.example.com',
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

  test('accepts a dashboardUrl override with the same rules', () => {
    const env = { TOKEN_SPLITWISE_URL: 'https://api.test' }
    expect(
      configured(loadConfig({ dashboardUrl: 'https://dash.test/' }, env))
        .dashboardUrl
    ).toBe('https://dash.test')
    expect(
      reason(loadConfig({ dashboardUrl: 'https://dash.test/app' }, env))
    ).toContain('option dashboardUrl')
    expect(
      configured(loadConfig({ dashboardUrl: 'http://localhost:5173' }, env))
        .dashboardUrl
    ).toBe('http://localhost:5173')
    expect(reason(loadConfig({ dashboardUrl: 'http://dash.test' }, env))).toBe(
      'option dashboardUrl must use https (http is allowed only for localhost)'
    )
  })

  test('is not configured without a URL, including an empty one', () => {
    expect(reason(loadConfig({}, {}))).toBe('TOKEN_SPLITWISE_URL is not set')
    expect(reason(loadConfig({}, { TOKEN_SPLITWISE_URL: '' }))).toBe(
      'TOKEN_SPLITWISE_URL is not set'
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
      expect(message).toContain('read only from the environment')
      expect(message).not.toContain(KEY)
    }
  )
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
    const seen: Request[] = []
    // Bun's `typeof fetch` also requires `preconnect`, which the client never calls.
    const fetchStub = (async (input: RequestInfo | URL) => {
      seen.push(new Request(input))
      return Response.json({
        id: 'u_1',
        handle: 'alice',
        display_name: 'Alice',
        created_at: '2026-01-01T00:00:00Z',
      })
    }) as unknown as typeof fetch
    await createApiClient(config, fetchStub).GET('/me')
    expect(seen[0]?.url).toBe('https://api.test/api/me')
    expect(seen[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
  })
})
