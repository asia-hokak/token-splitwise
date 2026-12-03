import { ApiError } from '@token-splitwise/sdk'

export function describeError(error: unknown) {
  if (error instanceof ApiError && error.status === 403) {
    return "You don't have permission to do that."
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Something went wrong. Try again.'
}

export function isStatus(error: unknown, status: number) {
  return error instanceof ApiError && error.status === status
}

export function formatDate(timestamp: string) {
  return new Date(timestamp).toLocaleDateString(undefined, {
    dateStyle: 'medium',
  })
}
