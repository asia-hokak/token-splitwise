import { For, type JSX, Match, Show, Switch } from 'solid-js'
import { confirm } from '@/components/confirm'
import { DateOnly } from '@/components/date-time'
import { showDialog } from '@/components/focus'
import { ErrorState, LoadingState } from '@/components/states'
import { TextField } from '@/components/text-field'
import { createAuthForm } from '@/features/auth/auth-form'
import { useMe } from '@/hooks/use-me'
import { describeError, serverFieldErrors } from '@/lib/errors'
import { notify } from '@/lib/notify'
import { z } from '@/lib/zod'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Card, FormDialog, validateWith } from './parts'
import { useChangePassword, useLogoutOtherSessions } from './queries'

function Fact(props: { label: string; children: JSX.Element }) {
  return (
    <div class='flex min-w-0 flex-col gap-0.5'>
      <dt class='text-[12px] text-v2-text-text-muted'>{props.label}</dt>
      <dd class='text-[13px] font-medium wrap-anywhere text-v2-text-text-base'>
        {props.children}
      </dd>
    </div>
  )
}

export function ProfileCard() {
  const me = useMe()

  return (
    <Card title='Profile'>
      <Switch>
        <Match when={me.isPending}>
          <LoadingState label='Loading profile…' />
        </Match>
        <Match when={me.isError}>
          <ErrorState
            title="Couldn't load your profile."
            description={describeError(me.error)}
            retrying={me.isFetching}
            onRetry={() => void me.refetch()}
          />
        </Match>
        <Match when={me.data}>
          {(user) => (
            <dl class='grid gap-4 sm:grid-cols-3'>
              <Fact label='Display name'>{user().display_name}</Fact>
              <Fact label='Handle'>@{user().handle}</Fact>
              <Fact label='Member since'>
                <DateOnly value={user().created_at} />
              </Fact>
            </dl>
          )}
        </Match>
      </Switch>
    </Card>
  )
}

function SettingRow(props: {
  title: string
  description: string
  children: JSX.Element
}) {
  return (
    <div class='flex flex-wrap items-center justify-between gap-2'>
      <div class='flex min-w-0 flex-col gap-0.5'>
        <p class='text-[13px] font-medium text-v2-text-text-base'>
          {props.title}
        </p>
        <p class='text-[13px] text-v2-text-text-muted'>{props.description}</p>
      </div>
      {props.children}
    </div>
  )
}

export function SecurityCard() {
  const dialog = useDialog()
  const logoutOthers = useLogoutOtherSessions()

  function logOutOthers() {
    void confirm(dialog, {
      title: 'Log out other sessions?',
      description:
        'Every other browser and device signed in to your account is signed out. This one stays signed in, and API keys are not affected.',
      confirmLabel: 'Log out others',
      danger: true,
      onConfirm: async () => {
        try {
          await logoutOthers.mutateAsync()
        } catch (error) {
          throw new Error(describeError(error), { cause: error })
        }
        notify({
          variant: 'success',
          title: 'Signed out of every other session.',
        })
      },
    })
  }

  return (
    <Card title='Security'>
      <SettingRow
        title='Password'
        description='Changing it signs out every other session.'
      >
        <Button
          variant='outline'
          onClick={() =>
            void showDialog(dialog, () => <ChangePasswordDialog />)
          }
        >
          Change password
        </Button>
      </SettingRow>
      <SettingRow
        title='Sessions'
        description='Sign out everywhere except here. API keys keep working.'
      >
        <Button variant='outline' onClick={logOutOthers}>
          Log out other sessions
        </Button>
      </SettingRow>
    </Card>
  )
}

const passwordSchema = z
  .object({
    current_password: z
      .string()
      .min(1, 'Enter your current password.')
      .max(256, 'Password must be at most 256 characters.'),
    new_password: z
      .string()
      .min(12, 'Password must be at least 12 characters.')
      .max(256, 'Password must be at most 256 characters.'),
    confirm_password: z.string().min(1, 'Confirm your new password.'),
  })
  .refine((values) => values.new_password === values.confirm_password, {
    message: 'Passwords do not match.',
    path: ['confirm_password'],
  })

type PasswordField = 'current_password' | 'new_password' | 'confirm_password'

const passwordInputs = [
  {
    name: 'current_password',
    label: 'Current password',
    autocomplete: 'current-password',
  },
  { name: 'new_password', label: 'New password', autocomplete: 'new-password' },
  {
    name: 'confirm_password',
    label: 'Confirm new password',
    autocomplete: 'new-password',
  },
] as const

function ChangePasswordDialog() {
  const dialog = useDialog()
  const changePassword = useChangePassword()
  const form = createAuthForm<PasswordField>(
    { current_password: '', new_password: '', confirm_password: '' },
    validateWith(passwordSchema)
  )

  const submit = form.onSubmit(async ({ current_password, new_password }) => {
    try {
      await changePassword.mutateAsync({ current_password, new_password })
    } catch (error) {
      const fields = serverFieldErrors(error, [
        'current_password',
        'new_password',
      ] as const)
      if (Object.keys(fields).length === 0) {
        form.setRoot({ type: 'server', message: describeError(error) })
        return
      }
      // Exact wording from src/server/internal/auth/password.go.
      if (fields.current_password === 'is incorrect') {
        fields.current_password = 'Your current password is incorrect.'
      }
      form.setFieldErrors(fields)
      return
    }
    notify({
      variant: 'success',
      title: 'Password changed. Your other sessions were signed out.',
    })
    dialog.close()
  })

  return (
    <FormDialog
      title='Change password'
      description='You stay signed in here. Every other session is signed out.'
      locked={form.submitting()}
      onSubmit={(event) =>
        form.submitting() ? event.preventDefault() : void submit(event)
      }
      footer={
        <Button
          type='submit'
          variant={form.submitting() ? 'loading' : 'contrast'}
          aria-disabled={form.submitting()}
        >
          Change password
        </Button>
      }
    >
      <For each={passwordInputs}>
        {(input) => (
          <TextField
            label={input.label}
            type='password'
            autocomplete={input.autocomplete}
            spellcheck={false}
            value={form.values[input.name]}
            onValue={(value) => form.set(input.name, value)}
            error={form.errors()[input.name]}
          />
        )}
      </For>
      <Show when={form.root()}>
        {(root) => (
          <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
            {root().message}
          </p>
        )}
      </Show>
    </FormDialog>
  )
}
