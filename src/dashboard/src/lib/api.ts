import { ApiError, createClient } from '@token-splitwise/sdk'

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

export const api = createClient({
  baseUrl: apiBaseUrl,
  auth: { type: 'cookie' },
})

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401
}
