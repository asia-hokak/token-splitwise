import { ApiError } from '@token-splitwise/sdk'
import { errorMessage } from '@/components/paged-section'

export function describeError(error: unknown) {
  return isStatus(error, 403)
    ? "You don't have permission to do that."
    : errorMessage(error)
}

export function isStatus(error: unknown, status: number) {
  return error instanceof ApiError && error.status === status
}

export function formatDate(timestamp: string) {
  return new Date(timestamp).toLocaleDateString(undefined, {
    dateStyle: 'medium',
  })
}
