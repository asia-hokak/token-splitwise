import { createSignal } from 'solid-js'
import { createStore } from 'solid-js/store'
import { useNavigate } from '@solidjs/router'
import { useQueryClient } from '@tanstack/solid-query'
import type { components } from '@token-splitwise/sdk'
import { meQueryOptions, safeRedirect } from '@/lib/session'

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
        // A server error placed on a field is announced by moving focus to it.
        if (Object.keys(errors()).length > 0)
          form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
      }
    },
  }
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
