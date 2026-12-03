import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { ApiError, type components } from '@token-splitwise/sdk'
import type { FieldValues, Path, UseFormReturn } from 'react-hook-form'
import { meQueryOptions, safeRedirect } from '@/lib/session'

function formatWait(seconds: number) {
  if (seconds < 60) return seconds === 1 ? '1 second' : `${seconds} seconds`
  const minutes = Math.ceil(seconds / 60)
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

export function authErrorMessage(error: unknown) {
  if (!(error instanceof ApiError)) {
    return 'We could not reach the server. Check your connection and try again.'
  }
  if (error.status === 429) {
    return error.retryAfterSeconds
      ? `Too many attempts. Try again in ${formatWait(error.retryAfterSeconds)}.`
      : 'Too many attempts. Wait a moment and try again.'
  }
  if (error.status === 400) {
    return 'Some details are not valid. Check them and try again.'
  }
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
