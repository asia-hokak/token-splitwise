import { type ApiClient, createClient } from '@token-splitwise/sdk'

export interface Config {
  readonly apiBaseUrl: string
  readonly proxyBaseUrl: string
  readonly dashboardUrl: string
  readonly sessionToken: string | undefined
  readonly apiKey: string | undefined
}

export type ConfigResult =
  | { readonly status: 'configured'; readonly config: Config }
  | { readonly status: 'not_configured'; readonly reason: string }

export type Env = Readonly<Record<string, string | undefined>>

export const SESSION_TOKEN_SOURCE =
  'Settings → API keys → Connect OpenCode in the dashboard (or see docs/install.md)'

const SUPPORTED_OPTIONS = ['serverUrl', 'dashboardUrl']
const VISIBLE_ASCII = /^[\x21-\x7e]+$/
const MAX_SECRET_LENGTH = 1024

/**
 * `TOKEN_SPLITWISE_URL` wins over option `serverUrl`; secrets come only from the environment.
 * Never throws, and a reason never contains a supplied value.
 */
export function loadConfig(
  options: Readonly<Record<string, unknown>>,
  env: Env = process.env
): ConfigResult {
  // Options live in opencode.json, which may be committed, so a secret there is refused
  // rather than used.
  for (const key of Object.keys(options)) {
    if (!SUPPORTED_OPTIONS.includes(key)) {
      return notConfigured(
        `unknown plugin option "${key}" (supported: ${SUPPORTED_OPTIONS.join(', ')}; ` +
          'TOKEN_SPLITWISE_SESSION_TOKEN and TOKEN_SPLITWISE_API_KEY are read only from the environment)'
      )
    }
  }

  const envUrl = nonEmpty(env.TOKEN_SPLITWISE_URL)
  const server = envUrl ?? options.serverUrl
  if (server === undefined || server === '') {
    return notConfigured('TOKEN_SPLITWISE_URL is not set')
  }
  const origin = parseOrigin(
    server,
    envUrl === undefined ? 'option serverUrl' : 'TOKEN_SPLITWISE_URL'
  )
  if ('error' in origin) return notConfigured(origin.error)

  let dashboardUrl = origin.origin
  if (options.dashboardUrl !== undefined) {
    const dashboard = parseOrigin(options.dashboardUrl, 'option dashboardUrl')
    if ('error' in dashboard) return notConfigured(dashboard.error)
    dashboardUrl = dashboard.origin
  }

  const sessionToken = nonEmpty(env.TOKEN_SPLITWISE_SESSION_TOKEN)
  if (sessionToken !== undefined) {
    if (!isHeaderSafe(sessionToken)) {
      return notConfigured(
        'TOKEN_SPLITWISE_SESSION_TOKEN must be a single bearer token of printable characters'
      )
    }
    if (sessionToken.startsWith('tsk_')) {
      return notConfigured(
        `TOKEN_SPLITWISE_SESSION_TOKEN holds a proxy API key; put it in TOKEN_SPLITWISE_API_KEY and set a session token from ${SESSION_TOKEN_SOURCE} instead`
      )
    }
  }

  const apiKey = nonEmpty(env.TOKEN_SPLITWISE_API_KEY)
  if (
    apiKey !== undefined &&
    !(apiKey.startsWith('tsk_') && isHeaderSafe(apiKey))
  ) {
    return notConfigured(
      'TOKEN_SPLITWISE_API_KEY must be a proxy API key starting with "tsk_"; create one in the dashboard'
    )
  }

  return {
    status: 'configured',
    config: {
      apiBaseUrl: `${origin.origin}/api`,
      proxyBaseUrl: `${origin.origin}/v1`,
      dashboardUrl,
      sessionToken,
      apiKey,
    },
  }
}

export function createApiClient(
  config: Config,
  fetchImpl?: typeof fetch
): ApiClient {
  return createClient({
    baseUrl: config.apiBaseUrl,
    auth: { type: 'bearer', getToken: () => config.sessionToken },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

function notConfigured(reason: string): ConfigResult {
  return { status: 'not_configured', reason }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === '' ? undefined : value
}

function isHeaderSafe(secret: string): boolean {
  return secret.length <= MAX_SECRET_LENGTH && VISIBLE_ASCII.test(secret)
}

// `hostname` is already normalised by URL, so "127.1" arrives as "127.0.0.1".
function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  )
}

function parseOrigin(
  raw: unknown,
  source: string
): { origin: string } | { error: string } {
  if (typeof raw !== 'string') return { error: `${source} must be a string` }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { error: `${source} is not a valid URL` }
  }
  // The URL carries the session token and proxy key, so plain http is only for this machine.
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopback(url.hostname))
  ) {
    return {
      error: `${source} must use https (http is allowed only for localhost)`,
    }
  }
  if (url.username !== '' || url.password !== '') {
    return { error: `${source} must not contain credentials` }
  }
  // Checked on the raw string: URL drops an empty "?" or "#".
  if (raw.includes('?') || raw.includes('#')) {
    return { error: `${source} must not contain a query or fragment` }
  }
  if (url.pathname !== '/') {
    return {
      error: `${source} must be a server origin such as https://splitwise.example.com, without a path`,
    }
  }
  return { origin: url.origin }
}
