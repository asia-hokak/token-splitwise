import { ApiError } from '@token-splitwise/sdk'
import { plain } from './format'

/** A failure whose message is already safe to show and tells the user what to do. */
export class CommandError extends Error {
  override readonly name = 'CommandError'
}

export function failureMessage(error: unknown): string {
  if (error instanceof CommandError) return error.message
  if (error instanceof ApiError) return apiErrorMessage(error)
  return 'Something unexpected went wrong. Try again, or use the dashboard.'
}

// The codes the server answers 409 with; another code's text is not shown.
const CONFLICT_CODES = ['conflict', 'idempotency_conflict']

function apiErrorMessage(error: ApiError): string {
  const { status } = error
  if (status === 401) {
    return 'Your Token Splitwise session expired or was revoked. Paste a new session token in /splitwise → Settings.'
  }
  if (status === 403 || status === 404)
    return 'That item does not exist or is not visible to you.'
  if (status === 409 && CONFLICT_CODES.includes(error.code))
    return plain(
      error.message,
      'That changed in the meantime. Run the command again.'
    )
  if (status === 429) {
    return error.retryAfterSeconds === undefined
      ? 'Too many requests. Try again shortly.'
      : `Too many requests. Try again in ${error.retryAfterSeconds} s.`
  }
  if (status === 400 && error.code === 'validation_failed')
    return `The server rejected the request: ${plain(validationDetail(error), 'invalid input')}`
  if (status >= 500)
    return `The Token Splitwise server failed (HTTP ${status}). Try again later.`
  return `The request failed (HTTP ${status}).`
}

// `validation_failed` carries a generic message; the reason the user can act on is per field.
function validationDetail(error: ApiError): string {
  const fields = Object.entries(error.fields)
  if (fields.length === 0) return error.message
  return fields.map(([field, reason]) => `${field} ${reason}`).join('; ')
}
