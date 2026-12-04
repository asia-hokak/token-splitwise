import { QueryClient } from '@tanstack/react-query'
import { ApiError } from '@token-splitwise/sdk'
import { PageCapError } from './fetch-all-pages'

const MAX_RETRIES = 2
const MAX_RETRY_DELAY_MS = 30_000

export function shouldRetryQuery(failureCount: number, error: unknown) {
  if (failureCount >= MAX_RETRIES) return false
  if (error instanceof PageCapError) return false
  if (!(error instanceof ApiError)) return true
  // Retrying sooner than Retry-After would only earn another 429.
  if (
    error.retryAfterSeconds !== undefined &&
    error.retryAfterSeconds * 1000 > MAX_RETRY_DELAY_MS
  ) {
    return false
  }
  return error.status === 429 || error.status >= 500
}

export function queryRetryDelay(failureCount: number, error: unknown) {
  if (error instanceof ApiError && error.retryAfterSeconds !== undefined) {
    return error.retryAfterSeconds * 1000
  }
  return Math.min(1000 * 2 ** failureCount, MAX_RETRY_DELAY_MS)
}

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetryQuery,
        retryDelay: queryRetryDelay,
        staleTime: 30_000,
      },
      // A paused mutation never settles, and the dialogs that wait on one
      // refuse to close, so an offline action fails instead.
      mutations: { networkMode: 'always' },
    },
  })
}

// For onSettled: a failed mutation still refreshes, but rejects at once. Its
// refetch often fails too, and waiting for the retries delays the error.
// invalidateQueries never rejects, so dropping the promise is safe.
export function awaitRefreshOnSuccess(
  error: unknown,
  refresh: Promise<unknown>
) {
  return error === null ? refresh : undefined
}
