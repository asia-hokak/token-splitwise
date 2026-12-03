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

export interface ClientOptions {
  /** Server origin, e.g. `http://localhost:8080`. The token is only ever sent here. */
  baseUrl: string
  /** Session token for the management API (or a `tsk_` key for `/v1/*`). Empty = no header. */
  getToken?: TokenSource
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

  constructor(
    status: number,
    code: string,
    message: string,
    fields: Record<string, string> = {}
  ) {
    super(message)
    this.status = status
    this.code = code
    this.fields = Object.freeze({ ...fields })
  }

  static fromResponse(status: number, body: unknown): ApiError {
    const envelope = readErrorEnvelope(body)
    if (envelope) {
      return new ApiError(
        status,
        envelope.code,
        envelope.message,
        envelope.fields
      )
    }
    return new ApiError(
      status,
      `http_${status}`,
      `Request failed with status ${status}`
    )
  }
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
  const getToken = options.getToken
  if (getToken) {
    client.use({
      async onRequest({ request }) {
        // A per-request `baseUrl` override must never receive the credential.
        if (new URL(request.url).origin !== allowedOrigin) return request
        const token = await getToken()
        if (token) request.headers.set('Authorization', `Bearer ${token}`)
        return request
      },
    })
  }
  return client
}

/** Resolves to the 2xx body (`undefined` for 204); rejects with `ApiError` otherwise. */
export async function unwrap<Data>(
  pending: Promise<{ data?: Data; error?: unknown; response: Response }>
): Promise<Data> {
  const result = await pending
  // openapi-fetch reports an empty non-2xx body as `error: undefined`, so `ok` decides.
  if (!result.response.ok) {
    throw ApiError.fromResponse(result.response.status, result.error)
  }
  // Invariant: response.ok means openapi-fetch took its success branch and set `data`.
  return result.data as Data
}
