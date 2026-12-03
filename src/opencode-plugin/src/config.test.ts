import { describe, expect, test } from 'bun:test'

import { createApiClient, loadConfig, type Config, type ConfigResult } from './config'

// Synthetic placeholders, not credentials.
const KEY = 'tsk_test_0123456789abcdef'
const SESSION = 'test-session-placeholder'

function configured(result: ConfigResult): Config {
  if (result.status !== 'configured') throw new Error(`expected configured, got: ${result.reason}`)
  return result.config
}

function reason(result: ConfigResult): string {
  if (result.status !== 'not_configured') throw new Error('expected not_configured')
  return result.reason
}

describe('loadConfig', () => {
  test('derives /api, /v1 and the dashboard from the server origin', () => {
    const config = configured(
      loadConfig({}, {
        TOKEN_SPLITWISE_URL: 'https://splitwise.example.com/',
        TOKEN_SPLITWISE_SESSION_TOKEN: SESSION,
        TOKEN_SPLITWISE_API_KEY: KEY,
      })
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
    const config = configured(loadConfig({}, { TOKEN_SPLITWISE_URL: 'http://127.0.0.1:8080' }))
    expect(config.proxyBaseUrl).toBe('http://127.0.0.1:8080/v1')
    expect(config.sessionToken).toBeUndefined()
    expect(config.apiKey).toBeUndefined()
  })

  test('falls back to the serverUrl option, and the environment wins over it', () => {
    expect(configured(loadConfig({ serverUrl: 'http://option.test' }, {})).apiBaseUrl).toBe(
      'http://option.test/api'
    )
    const both = loadConfig({ serverUrl: 'http://option.test' }, { TOKEN_SPLITWISE_URL: 'http://env.test' })
    expect(configured(both).apiBaseUrl).toBe('http://env.test/api')
  })

  test('accepts a dashboardUrl override with the same rules', () => {
    const env = { TOKEN_SPLITWISE_URL: 'http://api.test' }
    expect(configured(loadConfig({ dashboardUrl: 'https://dash.test/' }, env)).dashboardUrl).toBe(
      'https://dash.test'
    )
    expect(reason(loadConfig({ dashboardUrl: 'https://dash.test/app' }, env))).toContain(
      'option dashboardUrl'
    )
  })

  test('is not configured without a URL, including an empty one', () => {
    expect(reason(loadConfig({}, {}))).toBe('TOKEN_SPLITWISE_URL is not set')
    expect(reason(loadConfig({}, { TOKEN_SPLITWISE_URL: '' }))).toBe('TOKEN_SPLITWISE_URL is not set')
  })

  test.each([
    ['not-a-url', 'is not a valid URL'],
    ['ftp://splitwise.test', 'must use http or https'],
    ['javascript:alert(1)', 'must use http or https'],
    ['http://user:hunter2@splitwise.test', 'must not contain credentials'],
    ['http://splitwise.test/?token=abc', 'must not contain a query or fragment'],
    ['http://splitwise.test/#x', 'must not contain a query or fragment'],
    ['http://splitwise.test/api', 'without a path'],
  ])('rejects TOKEN_SPLITWISE_URL=%p', (url, expected) => {
    const message = reason(loadConfig({}, { TOKEN_SPLITWISE_URL: url }))
    expect(message).toStartWith('TOKEN_SPLITWISE_URL ')
    expect(message).toContain(expected)
    expect(message).not.toContain('hunter2')
    expect(message).not.toContain('abc')
  })

  test('rejects a non-string serverUrl option', () => {
    expect(reason(loadConfig({ serverUrl: 8080 }, {}))).toBe('option serverUrl must be a string')
  })

  test('rejects an API key without the tsk_ prefix and never echoes it', () => {
    const message = reason(
      loadConfig({}, { TOKEN_SPLITWISE_URL: 'http://api.test', TOKEN_SPLITWISE_API_KEY: 'sk-real-looking-1234' })
    )
    expect(message).toContain('TOKEN_SPLITWISE_API_KEY must be a proxy API key starting with "tsk_"')
    expect(message).not.toContain('sk-real-looking-1234')
  })

  test('rejects secrets containing whitespace or control characters', () => {
    const env = { TOKEN_SPLITWISE_URL: 'http://api.test' }
    expect(reason(loadConfig({}, { ...env, TOKEN_SPLITWISE_API_KEY: `${KEY}\nX-Evil: 1` }))).toContain(
      'TOKEN_SPLITWISE_API_KEY'
    )
    expect(reason(loadConfig({}, { ...env, TOKEN_SPLITWISE_SESSION_TOKEN: 'two words' }))).toContain(
      'TOKEN_SPLITWISE_SESSION_TOKEN'
    )
  })

  test('rejects a proxy key placed in the session token variable without echoing it', () => {
    const message = reason(
      loadConfig({}, { TOKEN_SPLITWISE_URL: 'http://api.test', TOKEN_SPLITWISE_SESSION_TOKEN: KEY })
    )
    expect(message).toContain('holds a proxy API key')
    expect(message).not.toContain(KEY)
  })

  test.each(['apiKey', 'sessionToken', 'token'])(
    'refuses the secret-looking option %p instead of using it',
    (option) => {
      const message = reason(loadConfig({ [option]: KEY }, { TOKEN_SPLITWISE_URL: 'http://api.test' }))
      expect(message).toContain(`unknown plugin option "${option}"`)
      expect(message).toContain('read only from the environment')
      expect(message).not.toContain(KEY)
    }
  )
})

describe('createApiClient', () => {
  test('calls <server>/api with the session token as a bearer', async () => {
    const config = configured(
      loadConfig({}, { TOKEN_SPLITWISE_URL: 'http://api.test', TOKEN_SPLITWISE_SESSION_TOKEN: SESSION })
    )
    const seen: Request[] = []
    // Bun's `typeof fetch` also requires `preconnect`, which the client never calls.
    const fetchStub = (async (input: RequestInfo | URL) => {
      seen.push(new Request(input))
      return Response.json({ id: 'u_1', handle: 'alice', display_name: 'Alice', created_at: '2026-01-01T00:00:00Z' })
    }) as unknown as typeof fetch
    await createApiClient(config, fetchStub).GET('/me')
    expect(seen[0]?.url).toBe('http://api.test/api/me')
    expect(seen[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
  })
})
