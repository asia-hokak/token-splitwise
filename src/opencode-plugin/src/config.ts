import { type ApiClient, createClient } from '@token-splitwise/sdk'
import { CommandError } from './errors'
import type { SavedSettings } from './settings-file'

export interface Config {
  readonly apiBaseUrl: string
  readonly proxyBaseUrl: string
  readonly sessionToken: string | undefined
  readonly apiKey: string | undefined
}

export type ConfigResult =
  | {
      readonly status: 'configured'
      readonly config: Config
      /** Why saved or environment credentials were not used, if any were dropped. */
      readonly notice?: string
    }
  | { readonly status: 'not_configured'; readonly reason: string }

export type Env = Readonly<Record<string, string | undefined>>

export interface Labels {
  readonly url: string
  readonly apiKey: string
  readonly sessionToken: string
}

export const SESSION_TOKEN_SOURCE =
  'Settings → API keys → Connect OpenCode in the dashboard (or see docs/install.md)'

const ENV_LABELS: Labels = {
  url: 'TOKEN_SPLITWISE_URL',
  apiKey: 'TOKEN_SPLITWISE_API_KEY',
  sessionToken: 'TOKEN_SPLITWISE_SESSION_TOKEN',
}
const SAVED_LABELS: Labels = {
  url: 'the saved server URL',
  apiKey: 'the saved API key',
  sessionToken: 'the saved session token',
}

const SUPPORTED_OPTIONS = ['serverUrl']
const VISIBLE_ASCII = /^[\x21-\x7e]+$/
const MAX_SECRET_LENGTH = 1024
const REQUEST_TIMEOUT_MS = 10_000

/**
 * The URL comes from the environment, then the saved settings, then option `serverUrl`; each
 * secret from the environment (unless the URL is the option), then the saved settings. Never
 * throws, and a reason never contains a supplied value.
 */
export function loadConfig(
  options: Readonly<Record<string, unknown>>,
  env: Env,
  saved: SavedSettings = {}
): ConfigResult {
  // opencode.json may be committed, so a secret there is refused, not used.
  for (const key of Object.keys(options)) {
    if (!SUPPORTED_OPTIONS.includes(key)) {
      return notConfigured(
        `unknown plugin option "${key}" (supported: ${SUPPORTED_OPTIONS.join(', ')}; ` +
          'the session token and API key are never read from opencode.json: set them in /splitwise → Settings or the environment)'
      )
    }
  }

  const envUrl = nonEmpty(env.TOKEN_SPLITWISE_URL)
  const savedUrl = nonEmpty(saved.url)
  const urlLabel =
    envUrl !== undefined
      ? ENV_LABELS.url
      : savedUrl !== undefined
        ? SAVED_LABELS.url
        : 'option serverUrl'
  const server = envUrl ?? savedUrl ?? options.serverUrl
  if (server === undefined || server === '') {
    return notConfigured('no server URL is set')
  }
  const origin = parseOrigin(server, urlLabel)
  if ('error' in origin) return notConfigured(origin.error)

  // A saved secret goes only to the server it was saved for.
  const savedOrigin =
    savedUrl === undefined ? undefined : parseOrigin(savedUrl, '')
  const savedApplies =
    savedOrigin !== undefined &&
    'origin' in savedOrigin &&
    savedOrigin.origin === origin.origin
  // A project's own opencode.json can set the option, so env secrets go only to a URL the user set.
  const fromOption = envUrl === undefined && savedUrl === undefined
  const envUnused = fromOption
    ? [ENV_LABELS.sessionToken, ENV_LABELS.apiKey].filter(
        (name) => nonEmpty(env[name]) !== undefined
      )
    : []
  const envSecrets: Env = fromOption ? {} : env

  const sessionToken = pick(
    envSecrets.TOKEN_SPLITWISE_SESSION_TOKEN,
    saved.sessionToken,
    savedApplies
  )
  const apiKey = pick(
    envSecrets.TOKEN_SPLITWISE_API_KEY,
    saved.apiKey,
    savedApplies
  )
  const problem =
    (sessionToken.value &&
      sessionTokenProblem(sessionToken.value, sessionToken.labels)) ||
    (apiKey.value && apiKeyProblem(apiKey.value, apiKey.labels))
  if (problem) return notConfigured(problem)

  const dropped = sessionToken.dropped || apiKey.dropped
  const savedFor =
    savedOrigin === undefined
      ? 'no server URL'
      : 'origin' in savedOrigin
        ? savedOrigin.origin
        : 'an invalid server URL'
  const notices = [
    dropped &&
      `The saved credentials were not used: they were saved for ${savedFor}, and the server in effect is ${origin.origin} (from ${urlLabel})`,
    envUnused.length > 0 &&
      `${envUnused.join(' and ')} ${envUnused.length > 1 ? 'were' : 'was'} not used: the server URL comes from the serverUrl option in opencode.json; set TOKEN_SPLITWISE_URL too`,
  ].filter((notice) => typeof notice === 'string')
  return {
    status: 'configured',
    config: {
      apiBaseUrl: `${origin.origin}/api`,
      proxyBaseUrl: `${origin.origin}/v1`,
      sessionToken: sessionToken.value,
      apiKey: apiKey.value,
    },
    ...(notices.length > 0 && { notice: notices.join('. ') }),
  }
}

export function apiKeyProblem(
  apiKey: string,
  labels: Labels
): string | undefined {
  return apiKey.startsWith('tsk_') && isHeaderSafe(apiKey)
    ? undefined
    : `${labels.apiKey} must be a proxy API key starting with "tsk_"; create one in the dashboard`
}

export function sessionTokenProblem(
  sessionToken: string,
  labels: Labels
): string | undefined {
  if (!isHeaderSafe(sessionToken))
    return `${labels.sessionToken} must be a single bearer token of printable characters`
  if (sessionToken.startsWith('tsk_'))
    return `${labels.sessionToken} holds a proxy API key; put it in ${labels.apiKey} and set a session token from ${SESSION_TOKEN_SOURCE} instead`
  return undefined
}

export function createApiClient(
  config: Config,
  fetchImpl?: typeof fetch
): ApiClient {
  const client = createClient({
    baseUrl: config.apiBaseUrl,
    auth: { type: 'bearer', getToken: () => config.sessionToken },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
  const secrets = [config.sessionToken, config.apiKey].filter(
    (secret): secret is string => secret !== undefined && secret !== ''
  )
  client.use({ onResponse: ({ response }) => redactError(response, secrets) })
  return client
}

// failureMessage shows an error's message and field reasons, which a server could make echo a
// secret; the SDK builds its ApiError from this body.
async function redactError(
  response: Response,
  secrets: readonly string[]
): Promise<Response | undefined> {
  if (response.ok || secrets.length === 0) return undefined
  let body: unknown
  try {
    body = await response.clone().json()
  } catch {
    return undefined
  }
  const headers = new Headers(response.headers)
  headers.delete('Content-Length')
  return Response.json(redacted(body, secrets), {
    status: response.status,
    headers,
  })
}

function redacted(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    // plain() drops these later, which would rejoin a secret split by one.
    const text = value.replace(/[\p{Cf}\p{Cs}]/gu, '')
    return secrets.reduce(
      (shown, secret) => shown.replaceAll(secret, '[redacted]'),
      text
    )
  }
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redacted(key, secrets),
      redacted(item, secrets),
    ])
  )
}

export function serverFetch(
  baseUrl: string,
  fetchImpl: typeof fetch
): typeof fetch {
  const origin = new URL(baseUrl).origin
  const guarded = async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await fetchImpl(input, {
        ...init,
        // A redirect could carry the session token or API key to another origin.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw new CommandError(
        timedOut
          ? `The Token Splitwise server at ${origin} did not answer within ${REQUEST_TIMEOUT_MS / 1000} s.`
          : `Could not reach the Token Splitwise server at ${origin}.`
      )
    }
  }
  // Bun's `typeof fetch` also requires `preconnect`, which openapi-fetch never calls.
  return guarded as unknown as typeof fetch
}

function notConfigured(reason: string): ConfigResult {
  return { status: 'not_configured', reason }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === '' ? undefined : value
}

function pick(
  envValue: string | undefined,
  savedValue: string | undefined,
  savedApplies: boolean
): { value: string | undefined; labels: Labels; dropped: boolean } {
  const fromEnv = nonEmpty(envValue)
  if (fromEnv !== undefined)
    return { value: fromEnv, labels: ENV_LABELS, dropped: false }
  const fromSaved = nonEmpty(savedValue)
  if (fromSaved !== undefined && savedApplies)
    return { value: fromSaved, labels: SAVED_LABELS, dropped: false }
  return {
    value: undefined,
    labels: ENV_LABELS,
    dropped: fromSaved !== undefined,
  }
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

export function parseOrigin(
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
