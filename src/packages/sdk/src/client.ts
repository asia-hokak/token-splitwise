// openapi-fetch (~6 kB, one tiny dep) gives path/param/body/response typing straight
// from the generated `paths`; a hand-rolled client would have to re-derive those types.
import createFetchClient, { type Client } from 'openapi-fetch'

import type { paths } from './generated/schema'

export type ApiClient = Client<paths>

type TokenSource = () =>
  | string
  | null
  | undefined
  | Promise<string | null | undefined>

/**
 * How requests authenticate. Exactly one credential is ever sent, and only to `baseUrl`'s
 * origin; requests to any other origin go out with `credentials: 'omit'` and no header.
 * - `cookie`: browsers. `credentials: 'include'` so the httpOnly `ts_session` cookie rides
 *   along; no Authorization header.
 * - `bearer`: the plugin and other non-browser clients. `Authorization: Bearer <token>`
 *   and `credentials: 'omit'`. The management API takes a session token, never a `tsk_`
 *   proxy key. An empty token sends no header.
 */
export type ClientAuth =
  | { type: 'cookie' }
  | { type: 'bearer'; getToken: TokenSource }

export interface ClientOptions {
  /**
   * Management API base, e.g. `http://localhost:8080/api`; credentials go only to its origin.
   * `/healthz` and `/v1/*` are served at the origin root, so a client with this base cannot
   * reach them: it would request `/api/healthz` and `/api/v1/...`.
   */
  baseUrl: string
  /** Absent: requests carry no credential. */
  auth?: ClientAuth
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/**
 * Non-2xx response, carrying the contract's `Error` envelope when the server sent one.
 * Bodies that do not match the envelope are never echoed into `message`.
 */
export class ApiError extends Error {
  override readonly name = 'ApiError'
  readonly status: number
  readonly code: string
  readonly fields: Readonly<Record<string, string>>
  /** From a valid `Retry-After: <seconds>` header (sent with 429); otherwise undefined. */
  readonly retryAfterSeconds: number | undefined

  constructor(
    status: number,
    code: string,
    message: string,
    fields: Record<string, string> = {},
    retryAfterSeconds?: number
  ) {
    super(message)
    this.status = status
    this.code = code
    this.fields = Object.freeze({ ...fields })
    this.retryAfterSeconds = retryAfterSeconds
  }

  /** `body` is the already-parsed response body, if any. */
  static fromResponse(response: Response, body: unknown): ApiError {
    const { status } = response
    const retryAfter = parseRetryAfter(response.headers.get('Retry-After'))
    const envelope = readErrorEnvelope(body)
    if (envelope) {
      return new ApiError(status, envelope.code, envelope.message, envelope.fields, retryAfter)
    }
    return new ApiError(
      status,
      `http_${status}`,
      `Request failed with status ${status}`,
      {},
      retryAfter
    )
  }
}

/**
 * The contract declares `Retry-After` as integer seconds, minimum 1. Anything else
 * (absent, an HTTP-date, "0", "1.5", "-3", leading zeros, beyond 2^53) is undefined.
 */
export function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^[1-9][0-9]*$/.test(header)) return undefined
  const seconds = Number(header)
  return Number.isSafeInteger(seconds) ? seconds : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readErrorEnvelope(
  body: unknown
): { code: string; message: string; fields: Record<string, string> } | null {
  if (!isRecord(body) || !isRecord(body.error)) return null
  const { code, message, fields } = body.error
  if (typeof code !== 'string' || code === '' || typeof message !== 'string') {
    return null
  }
  const stringFields: Record<string, string> = {}
  if (isRecord(fields)) {
    for (const [key, text] of Object.entries(fields)) {
      if (typeof text === 'string') stringFields[key] = text
    }
  }
  return { code, message, fields: stringFields }
}

/**
 * Typed client for `contracts/openapi.yaml`. Calls return openapi-fetch's
 * `{ data, error, response }`; wrap them in `unwrap()` to get the data or an `ApiError`.
 * There are no automatic retries; POSTs that must be retry-safe take the contract's
 * `Idempotency-Key` header, which the caller supplies.
 */
export function createClient(options: ClientOptions): ApiClient {
  const allowedOrigin = new URL(options.baseUrl).origin
  const client = createFetchClient<paths>({
    baseUrl: options.baseUrl,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
  const auth = options.auth
  if (auth) {
    client.use({
      onRequest: ({ request }) => withCredentials(request, auth, allowedOrigin),
    })
  }
  return client
}

/**
 * Applies `auth` to `request`. Not exported from the package; shared with the event stream
 * so both follow one rule: a per-request URL on another origin never gets the credential.
 */
export async function withCredentials(
  request: Request,
  auth: ClientAuth,
  allowedOrigin: string
): Promise<Request> {
  if (new URL(request.url).origin !== allowedOrigin) {
    return new Request(request, { credentials: 'omit' })
  }
  if (auth.type === 'cookie') return new Request(request, { credentials: 'include' })
  const token = await auth.getToken()
  if (token) request.headers.set('Authorization', `Bearer ${token}`)
  return new Request(request, { credentials: 'omit' })
}

/** Resolves to the 2xx body (`undefined` for 204); rejects with `ApiError` otherwise. */
export async function unwrap<Data>(
  pending: Promise<{ data?: Data; error?: unknown; response: Response }>
): Promise<Data> {
  const result = await pending
  // openapi-fetch reports an empty non-2xx body as `error: undefined`, so `ok` decides.
  if (!result.response.ok) {
    throw ApiError.fromResponse(result.response, result.error)
  }
  // Invariant: response.ok means openapi-fetch took its success branch and set `data`.
  return result.data as Data
}
