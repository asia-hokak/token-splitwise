import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { ApiError, type components } from '@token-splitwise/sdk'
import type { FieldValues, Path, UseFormReturn } from 'react-hook-form'
import { NetworkError, serverBusyMessage } from '@/lib/api'
import { formatWait } from '@/lib/format-wait'
import { meQueryOptions, safeRedirect } from '@/lib/session'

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

export function setServerFieldErrors<T extends FieldValues>(
  form: UseFormReturn<T>,
  error: unknown,
  names: readonly Path<T>[]
) {
  if (!(error instanceof ApiError) || error.status !== 400) return false
  let matched = false
  for (const name of names) {
    const message = error.fields[name]
    if (message) {
      form.setError(name, { message })
      matched = true
    }
  }
  return matched
}

export const handlePattern = /^[a-z0-9_]{3,32}$/
export const handleRuleMessage =
  'Handle must be 3 to 32 lowercase letters, digits or underscores.'

export function useFinishSignIn() {
  const queryClient = useQueryClient()
  const router = useRouter()

  return async (
    user: components['schemas']['User'],
    redirect: string | undefined
  ) => {
    // A new session must not see data cached for whoever signed in before.
    queryClient.clear()
    queryClient.setQueryData(meQueryOptions.queryKey, user)
    await router.navigate({
      href: safeRedirect(redirect) ?? '/',
      replace: true,
    })
  }
}
