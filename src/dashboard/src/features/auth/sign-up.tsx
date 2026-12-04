import { Show } from 'solid-js'
import { A } from '@solidjs/router'
import { unwrap } from '@token-splitwise/sdk'
import { AuthLayout } from '@/components/auth-layout'
import { TextField } from '@/components/text-field'
import { api, isInsecureOrigin, isStatus } from '@/lib/api'
import { authErrorMessage, serverFieldErrors } from '@/lib/errors'
import { notify } from '@/lib/notify'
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

type Field = 'display_name' | 'handle' | 'password' | 'confirm_password'

function validate(values: Record<Field, string>) {
  const errors: Partial<Record<Field, string>> = {}
  const name = values.display_name.trim()
  if (!name) errors.display_name = 'Display name is required.'
  else if (name.length > 64)
    errors.display_name = 'Display name must be at most 64 characters.'
  if (!values.handle) errors.handle = 'Handle is required.'
  else if (!handlePattern.test(values.handle)) errors.handle = handleRuleMessage
  if (values.password.length < 12)
    errors.password = 'Password must be at least 12 characters.'
  else if (values.password.length > 256)
    errors.password = 'Password must be at most 256 characters.'
  if (!values.confirm_password)
    errors.confirm_password = 'Confirm your password.'
  else if (values.password !== values.confirm_password)
    errors.confirm_password = 'Passwords do not match.'
  return errors
}

export function SignUp() {
  const page = useAuthPage()
  const finishSignIn = useFinishSignIn()
  const form = createAuthForm<Field>(
    { display_name: '', handle: '', password: '', confirm_password: '' },
    validate
  )

  const submit = form.onSubmit(async (values) => {
    try {
      const session = await unwrap(
        api.POST('/auth/register', {
          body: {
            display_name: values.display_name.trim(),
            handle: values.handle,
            password: values.password,
            session_mode: 'cookie',
          },
        })
      )
      notify({
        variant: 'success',
        title: isInsecureOrigin()
          ? 'Your account is ready. Sign in over https to use it.'
          : 'Your account is ready.',
      })
      finishSignIn(session.user, page.redirect())
    } catch (error) {
      const fields = serverFieldErrors(error, [
        'display_name',
        'handle',
        'password',
      ] as const)
      if (isStatus(error, 409)) {
        form.setFieldErrors({
          handle: 'That handle is already taken. Choose another one.',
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
              Create an account
            </h1>
            <p class='text-[13px] text-v2-text-text-muted'>
              Pick a handle your friends can find you by.
            </p>
          </div>
          {/* https on this address would still get the 403, so it shows alone. */}
          <Show when={form.root()?.type !== 'origin'}>
            <InsecureOriginNotice />
          </Show>
          <form noValidate onSubmit={submit} class='flex flex-col gap-4'>
            <TextField
              class='w-full'
              label='Display name'
              autocomplete='nickname'
              value={form.values.display_name}
              onValue={(value) => form.set('display_name', value)}
              error={form.errors().display_name}
            />
            <TextField
              class='w-full'
              label='Handle'
              autocomplete='username'
              autocapitalize='none'
              spellcheck={false}
              description='3 to 32 lowercase letters, digits or underscores.'
              value={form.values.handle}
              onValue={(value) => form.set('handle', value)}
              error={form.errors().handle}
            />
            <TextField
              class='w-full'
              label='Password'
              type='password'
              autocomplete='new-password'
              description='At least 12 characters.'
              value={form.values.password}
              onValue={(value) => form.set('password', value)}
              error={form.errors().password}
            />
            <TextField
              class='w-full'
              label='Confirm password'
              type='password'
              autocomplete='new-password'
              value={form.values.confirm_password}
              onValue={(value) => form.set('confirm_password', value)}
              error={form.errors().confirm_password}
            />
            <Show when={form.root()}>
              {(root) => (
                <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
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
              Create account
            </Button>
          </form>
          <p class='text-center text-[13px] text-v2-text-text-muted'>
            Already have an account?{' '}
            <A
              href={authHref('/sign-in', page.redirect())}
              class='font-medium text-v2-text-text-base underline underline-offset-4'
            >
              Sign in
            </A>
          </p>
        </div>
      </Show>
    </AuthLayout>
  )
}
