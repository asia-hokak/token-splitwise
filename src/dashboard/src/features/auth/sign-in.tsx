import { Show, createUniqueId } from 'solid-js'
import { A } from '@solidjs/router'
import { unwrap } from '@token-splitwise/sdk'
import { AuthLayout } from '@/components/auth-layout'
import { TextField } from '@/components/text-field'
import { api, isStatus, isUnauthorized } from '@/lib/api'
import { authErrorMessage, serverFieldErrors } from '@/lib/errors'
import { authHref } from '@/lib/session'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import {
  createAuthForm,
  handlePattern,
  handleRuleMessage,
  useFinishSignIn,
} from './auth-form'
import { InsecureOriginNotice } from './insecure-origin-notice'
import { useAuthPage } from './use-auth-page'

type Field = 'handle' | 'password'

function validate(values: Record<Field, string>) {
  const errors: Partial<Record<Field, string>> = {}
  if (!values.handle) errors.handle = 'Handle is required.'
  else if (!handlePattern.test(values.handle)) errors.handle = handleRuleMessage
  if (!values.password) errors.password = 'Password is required.'
  else if (values.password.length > 256)
    errors.password = 'Password must be at most 256 characters.'
  return errors
}

export function SignIn() {
  const page = useAuthPage()
  const finishSignIn = useFinishSignIn()
  const form = createAuthForm<Field>({ handle: '', password: '' }, validate)
  const alertId = createUniqueId()
  // Wrong credentials belong to both fields, so both point at the one alert.
  const credentialsAlert = () =>
    form.root()?.type === 'credentials' ? alertId : undefined

  const submit = form.onSubmit(async (values) => {
    try {
      const session = await unwrap(
        api.POST('/auth/login', {
          body: { ...values, session_mode: 'cookie' },
        })
      )
      finishSignIn(session.user, page.redirect())
    } catch (error) {
      const fields = serverFieldErrors(error, ['handle', 'password'] as const)
      if (isUnauthorized(error)) {
        form.setRoot({
          type: 'credentials',
          message: 'Handle or password is incorrect.',
        })
      } else if (Object.keys(fields).length > 0) {
        form.setFieldErrors(fields)
      } else {
        form.setRoot({
          type: isStatus(error, 403) ? 'origin' : 'server',
          message: authErrorMessage(error),
        })
      }
    }
  })

  return (
    <AuthLayout>
      <Show when={page.ready()}>
        <div class='flex flex-col gap-6'>
          <div class='flex flex-col gap-1'>
            <h1 class='text-[20px] leading-7 font-medium text-v2-text-text-base'>
              Sign in
            </h1>
            <p class='text-[13px] text-v2-text-text-muted'>
              Enter your handle and password to continue.
            </p>
          </div>
          {/* https on this address would still get the 403, so it shows alone. */}
          <Show when={form.root()?.type !== 'origin'}>
            <InsecureOriginNotice />
          </Show>
          <form noValidate onSubmit={submit} class='flex flex-col gap-4'>
            <TextField
              class='w-full'
              label='Handle'
              autocomplete='username'
              autocapitalize='none'
              spellcheck={false}
              value={form.values.handle}
              onValue={(value) => form.set('handle', value)}
              error={form.errors().handle}
              alertId={credentialsAlert()}
            />
            <TextField
              class='w-full'
              label='Password'
              type='password'
              autocomplete='current-password'
              value={form.values.password}
              onValue={(value) => form.set('password', value)}
              error={form.errors().password}
              alertId={credentialsAlert()}
            />
            <Show when={form.root()}>
              {(root) => (
                <p
                  id={alertId}
                  role='alert'
                  class='text-[13px] text-v2-state-fg-danger'
                >
                  {root().message}
                </p>
              )}
            </Show>
            <Button
              type='submit'
              size='large'
              variant={form.submitting() ? 'loading' : 'contrast'}
              disabled={form.submitting()}
            >
              Sign in
            </Button>
          </form>
          <p class='text-center text-[13px] text-v2-text-text-muted'>
            New to Token Splitwise?{' '}
            <A
              href={authHref('/sign-up', page.redirect())}
              class='font-medium text-v2-text-text-base underline underline-offset-4'
            >
              Create an account
            </A>
          </p>
        </div>
      </Show>
    </AuthLayout>
  )
}
