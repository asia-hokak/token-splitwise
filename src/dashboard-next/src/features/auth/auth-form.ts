import { createSignal } from 'solid-js'
import { createStore } from 'solid-js/store'
import { useNavigate } from '@solidjs/router'
import { useQueryClient } from '@tanstack/solid-query'
import { ApiError, type components } from '@token-splitwise/sdk'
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

export const handlePattern = /^[a-z0-9_]{3,32}$/
export const handleRuleMessage =
  'Handle must be 3 to 32 lowercase letters, digits or underscores.'

type FieldErrors<N extends string> = Partial<Record<N, string>>
type RootError = { type: 'credentials' | 'origin' | 'server'; message: string }

// Validates on submit, then again on every edit, as the React forms did. A
// server error on a field lasts until the field is edited.
export function createAuthForm<N extends string>(
  initial: Record<N, string>,
  validate: (values: Record<N, string>) => FieldErrors<N>
) {
  const [values, setValues] = createStore({ ...initial })
  const [errors, setErrors] = createSignal<FieldErrors<N>>({})
  const [root, setRoot] = createSignal<RootError | null>(null)
  const [submitted, setSubmitted] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)
  const snapshot = () => ({ ...values }) as Record<N, string>

  return {
    values,
    errors,
    root,
    submitting,
    setRoot,
    setFieldErrors: (next: FieldErrors<N>) => setErrors(() => next),
    set(name: N, value: string) {
      ;(setValues as (key: N, value: string) => void)(name, value)
      if (submitted()) setErrors(() => validate(snapshot()))
    },
    onSubmit(send: (values: Record<N, string>) => Promise<void>) {
      return async (event: SubmitEvent) => {
        event.preventDefault()
        const form = event.currentTarget as HTMLFormElement
        setSubmitted(true)
        setRoot(null)
        const found = validate(snapshot())
        setErrors(() => found)
        if (Object.keys(found).length > 0) {
          form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
          return
        }
        setSubmitting(true)
        try {
          await send(snapshot())
        } finally {
          setSubmitting(false)
        }
      }
    },
  }
}

// The server's 400 names fields by their API names, which the forms share.
export function serverFieldErrors<N extends string>(
  error: unknown,
  names: readonly N[]
): FieldErrors<N> | null {
  if (!(error instanceof ApiError) || error.status !== 400) return null
  const found: FieldErrors<N> = {}
  for (const name of names) {
    const message = error.fields[name]
    if (message) found[name] = message
  }
  return Object.keys(found).length > 0 ? found : null
}

export function useFinishSignIn() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  return (
    user: components['schemas']['User'],
    redirect: string | undefined
  ) => {
    // A new session must not see data cached for whoever signed in before.
    queryClient.clear()
    queryClient.setQueryData(meQueryOptions.queryKey, user)
    navigate(safeRedirect(redirect) ?? '/', { replace: true })
  }
}
