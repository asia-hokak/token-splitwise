import { ApiError, createClient, unwrap } from '@token-splitwise/sdk'

// The SDK needs an absolute URL: it sends the session cookie only to that origin.
export function resolveApiBaseUrl(
  configured: string | undefined,
  origin: string
): string {
  return new URL(configured || '/api', origin).href.replace(/\/+$/, '')
}

export const apiBaseUrl = resolveApiBaseUrl(
  import.meta.env.VITE_API_BASE_URL,
  window.location.origin
)

// fetch rejects with a TypeError only when no response arrived; any other
// TypeError is a bug and keeps its own message.
export class NetworkError extends Error {
  override readonly name = 'NetworkError'
  constructor(cause: TypeError) {
    super(cause.message, { cause })
  }
}

export async function fetchOrNetworkError(
  ...args: Parameters<typeof fetch>
): Promise<Response> {
  try {
    return await fetch(...args)
  } catch (error) {
    throw error instanceof TypeError ? new NetworkError(error) : error
  }
}

export const api = createClient({
  baseUrl: apiBaseUrl,
  // Bun's fetch type adds preconnect, which openapi-fetch never calls.
  fetch: fetchOrNetworkError as typeof fetch,
  auth: { type: 'cookie' },
})

export function isStatus(error: unknown, status: number): error is ApiError {
  return error instanceof ApiError && error.status === status
}

export const sessionExpiredMessage = 'Your session has expired. Sign in again.'
export const serverBusyMessage =
  'The server is busy. Try again in a few seconds.'
export const insecureOriginMessage =
  "This address isn't secure (plain http), so your browser can't keep you signed in. Open Token Splitwise over https."

// Browsers drop the Secure session cookie outside a secure context (https or
// localhost), so every request after signing in gets a 401.
export function isInsecureOrigin() {
  return !window.isSecureContext
}

export function isUnauthorized(error: unknown): boolean {
  return isStatus(error, 401)
}

// A removal that finds nothing to remove already has the outcome asked for.
export async function removeOrGone(
  pending: Promise<{ error?: unknown; response: Response }>
): Promise<'removed' | 'gone'> {
  try {
    await unwrap(pending)
    return 'removed'
  } catch (error) {
    if (isStatus(error, 404)) return 'gone'
    throw error
  }
}
