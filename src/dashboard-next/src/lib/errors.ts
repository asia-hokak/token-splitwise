import { ApiError } from '@token-splitwise/sdk'
import {
  NetworkError,
  insecureOriginMessage,
  isInsecureOrigin,
  isStatus,
  isUnauthorized,
  serverBusyMessage,
  sessionExpiredMessage,
} from './api'
import { formatWait } from './format-wait'
import { type NotifyOptions, notify } from './notify'

// Server field names that read badly once humanised.
const fieldLabels: Record<string, string> = {
  base_url: 'Base URL',
  group_id: 'Group',
  'grantee.id': 'Friend or group',
  usd_limit: 'USD limit',
  'usd_limit.amount': 'USD limit',
}

function fieldLabel(field: string) {
  const name = field.replace(/[_.]/g, ' ')
  return fieldLabels[field] ?? `${name.charAt(0).toUpperCase()}${name.slice(1)}`
}

// A validation failure's message is generic; the reasons are in its fields.
function fieldErrors(fields: Readonly<Record<string, string>>) {
  return Object.entries(fields)
    .map(([field, message]) => {
      const reason = message.replace(/\.$/, '')
      return `${fieldLabel(field)}: ${reason}.`
    })
    .join(' ')
}

export function errorMessage(error: unknown) {
  if (error instanceof NetworkError) {
    return "Can't reach the server. Check your connection and try again."
  }
  if (error instanceof ApiError && error.code === 'idempotency_conflict') {
    return 'This request was already sent with different data. Close the dialog and try again.'
  }
  if (isUnauthorized(error)) {
    return isInsecureOrigin() ? insecureOriginMessage : sessionExpiredMessage
  }
  if (isStatus(error, 429)) {
    return error.retryAfterSeconds
      ? `Too many requests. Try again in ${formatWait(error.retryAfterSeconds)}.`
      : 'Too many requests. Wait a moment and try again.'
  }
  if (error instanceof ApiError && Object.keys(error.fields).length > 0) {
    return fieldErrors(error.fields)
  }
  if (isStatus(error, 404)) {
    return 'This no longer exists or you no longer have access. Close this and refresh.'
  }
  if (isStatus(error, 503)) return serverBusyMessage
  if (error instanceof ApiError && error.status >= 500) {
    return 'The server hit a problem. Try again in a moment.'
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Something went wrong. Try again.'
}

// The session-expiry listener already toasts a 401 and sends the user to sign in.
export function toastError(
  error: unknown,
  message: string,
  options?: Omit<NotifyOptions, 'title' | 'variant'>
) {
  if (!isUnauthorized(error)) {
    notify({ ...options, variant: 'error', title: message })
  }
}

export function describeError(error: unknown) {
  return isStatus(error, 403)
    ? "You don't have permission to do that."
    : errorMessage(error)
}

export function authErrorMessage(error: unknown) {
  if (error instanceof NetworkError) {
    return 'We could not reach the server. Check your connection and try again.'
  }
  if (!(error instanceof ApiError)) return 'Something went wrong. Try again.'
  if (error.status === 429) {
    return error.retryAfterSeconds
      ? `Too many attempts. Try again in ${formatWait(error.retryAfterSeconds)}.`
      : 'Too many attempts. Wait a moment and try again.'
  }
  if (error.status === 400) {
    return 'Some details are not valid. Check them and try again.'
  }
  if (error.status === 403) {
    return "This server doesn't accept sign-ins from this address. Open Token Splitwise at its configured address."
  }
  if (error.status === 503) return serverBusyMessage
  return 'Something went wrong on our side. Try again in a moment.'
}

// The per-field messages of a 400 for the given form fields; empty when the
// server named none of them, so the form shows a root error instead.
export function serverFieldErrors<Name extends string>(
  error: unknown,
  names: readonly Name[]
): Partial<Record<Name, string>> {
  const matched: Partial<Record<Name, string>> = {}
  if (!(error instanceof ApiError) || error.status !== 400) return matched
  for (const name of names) {
    const message = error.fields[name]
    if (message) matched[name] = message
  }
  return matched
}
