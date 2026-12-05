import { For, Show, createSignal } from 'solid-js'
import { unwrap } from '@token-splitwise/sdk'
import { confirm } from '@/components/confirm'
import { DateOnly, DateTime } from '@/components/date-time'
import { showDialog } from '@/components/focus'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { TextField } from '@/components/text-field'
import { createAuthForm } from '@/features/auth/auth-form'
import { useMe } from '@/hooks/use-me'
import { api, isStatus, isUnauthorized } from '@/lib/api'
import { copyText } from '@/lib/copy'
import { describeError, serverFieldErrors, toastError } from '@/lib/errors'
import { notify } from '@/lib/notify'
import { z } from '@/lib/zod'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Card, FormDialog, Secret, validateWith } from './parts'
import {
  type ApiKey,
  useApiKeys,
  useCreateApiKey,
  useRevokeApiKey,
} from './queries'

export function ConnectOpenCodeCard() {
  const dialog = useDialog()

  return (
    <Card
      title='OpenCode plugin'
      description='The plugin signs in as you with a session token. Get one here.'
      actions={
        <Button
          variant='contrast'
          icon='link'
          onClick={() =>
            void showDialog(dialog, () => <ConnectOpenCodeDialog />)
          }
        >
          Connect OpenCode
        </Button>
      }
    />
  )
}

const passwordSchema = z.object({
  password: z
    .string()
    .min(1, 'Enter your password.')
    .max(256, 'Password must be at most 256 characters.'),
})

// Not a mutation: the token stays out of the query client, and a wrong
// password's 401 never reaches the session-expiry listener.
function ConnectOpenCodeDialog() {
  const dialog = useDialog()
  const me = useMe()
  const [issued, setIssued] = createSignal<{
    token: string
    expiresAt: string
  }>()
  const form = createAuthForm<'password'>(
    { password: '' },
    validateWith(passwordSchema)
  )

  const submit = form.onSubmit(async ({ password }) => {
    const handle = me.data?.handle
    if (!handle) return
    // Cleared at once so the password is not kept; no error for the empty field.
    form.set('password', '')
    form.setFieldErrors({})
    try {
      const session = await unwrap(
        api.POST('/auth/login', {
          body: { handle, password, session_mode: 'bearer' },
        })
      )
      if (!session.token) {
        form.setRoot({
          type: 'server',
          message: 'The server did not return a token. Try again.',
        })
        return
      }
      setIssued({ token: session.token, expiresAt: session.expires_at })
    } catch (error) {
      if (isUnauthorized(error)) {
        form.setFieldErrors({ password: 'Password is incorrect.' })
      } else {
        form.setRoot({ type: 'server', message: describeError(error) })
      }
    }
  })

  return (
    <Show
      when={issued()}
      fallback={
        <FormDialog
          title='Connect OpenCode'
          description='Confirm your password to get a session token for the OpenCode plugin. You stay signed in here.'
          locked={form.submitting()}
          onSubmit={(event) =>
            form.submitting() ? event.preventDefault() : void submit(event)
          }
          footer={
            <Button
              type='submit'
              variant={form.submitting() ? 'loading' : 'contrast'}
              disabled={!me.data?.handle}
              aria-disabled={form.submitting()}
            >
              Get token
            </Button>
          }
        >
          <TextField
            label='Password'
            type='password'
            autocomplete='current-password'
            spellcheck={false}
            value={form.values.password}
            onValue={(value) => form.set('password', value)}
            error={form.errors().password}
          />
          <Show when={form.root()}>
            {(root) => (
              <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
                {root().message}
              </p>
            )}
          </Show>
        </FormDialog>
      }
    >
      {(token) => (
        <FormDialog
          title='Copy your session token'
          description={
            <>
              Set it as <code>TOKEN_SPLITWISE_SESSION_TOKEN</code> in the
              environment OpenCode runs in.
            </>
          }
          locked
          footer={
            <Button variant='contrast' onClick={() => dialog.close()}>
              Done
            </Button>
          }
        >
          <Secret
            label='Session token'
            value={token().token}
            copyLabel='Copy session token'
            onCopy={() =>
              void copyText(token().token, 'Session token', 'token')
            }
            warning="You won't see this token again. Copy it now and keep it secret: it signs in as you."
          />
          <p class='text-[13px] text-v2-text-text-muted'>
            It lasts 60 days and expires <DateTime value={token().expiresAt} />.
            Log out other sessions or change your password to end it sooner.
          </p>
        </FormDialog>
      )}
    </Show>
  )
}

export function ApiKeysSection() {
  const dialog = useDialog()
  const keys = useApiKeys()
  const revokeKey = useRevokeApiKey()

  function revoke(key: ApiKey) {
    void confirm(dialog, {
      title: 'Revoke API key?',
      description: `"${key.name}" (${key.prefix}…) stops working immediately. OpenCode sessions using it will fail.`,
      confirmLabel: 'Revoke',
      danger: true,
      onConfirm: async () => {
        const result = await revokeKey.mutateAsync(key.id)
        notify({
          variant: 'success',
          title:
            result === 'gone'
              ? `API key "${key.name}" was already removed.`
              : `API key "${key.name}" revoked.`,
        })
      },
    })
  }

  return (
    <Card
      title='API keys'
      description='Keys let the OpenCode plugin use the proxy as you.'
      actions={
        <Button
          variant='contrast'
          icon='plus'
          onClick={() => void showDialog(dialog, () => <CreateApiKeyDialog />)}
        >
          Create key
        </Button>
      }
    >
      <PagedSection
        query={keys}
        loadingLabel='Loading API keys…'
        errorTitle="Couldn't load API keys."
        empty={
          <EmptyState
            icon='lock'
            title='No API keys yet'
            description='Create a key and paste it into the OpenCode plugin.'
          />
        }
      >
        {(items) => (
          <RowList label='API keys'>
            <For each={items()}>
              {(key) => (
                <ListRow
                  title={key.name}
                  meta={
                    <>
                      <span class='font-mono'>{key.prefix}…</span> · Created{' '}
                      <DateOnly value={key.created_at} /> ·{' '}
                      <Show when={key.last_used_at} fallback='Never used'>
                        {(used) => (
                          <>
                            Last used <DateOnly value={used()} />
                          </>
                        )}
                      </Show>
                    </>
                  }
                  menu={[
                    {
                      label: 'Revoke',
                      danger: true,
                      onSelect: () => revoke(key),
                    },
                  ]}
                />
              )}
            </For>
          </RowList>
        )}
      </PagedSection>
    </Card>
  )
}

const keySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Name is required.')
    .max(64, 'Name must be 64 characters or fewer.'),
})

function CreateApiKeyDialog() {
  const dialog = useDialog()
  const createKey = useCreateApiKey()
  const form = createAuthForm<'name'>({ name: '' }, validateWith(keySchema))

  const submit = form.onSubmit(async (values) => {
    const name = values.name.trim()
    try {
      await createKey.mutateAsync(name)
      notify({ variant: 'success', title: `API key "${name}" created.` })
    } catch (error) {
      const fields = serverFieldErrors(error, ['name'] as const)
      if (fields.name) form.setFieldErrors(fields)
      else
        toastError(
          error,
          isStatus(error, 409) && error.code === 'conflict'
            ? 'You can have at most 25 API keys. Revoke one to create another.'
            : describeError(error)
        )
    }
  })

  return (
    <Show
      when={createKey.data?.secret}
      fallback={
        <FormDialog
          title='Create API key'
          description='The OpenCode plugin uses this key to reach the proxy.'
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
              Create key
            </Button>
          }
        >
          <TextField
            label='Name'
            placeholder='Laptop'
            autocomplete='off'
            value={form.values.name}
            onValue={(value) => form.set('name', value)}
            error={form.errors().name}
          />
        </FormDialog>
      }
    >
      {(secret) => (
        <FormDialog
          title='Copy your API key'
          description='Paste it into the OpenCode plugin configuration.'
          locked
          footer={
            <Button variant='contrast' onClick={() => dialog.close()}>
              Done
            </Button>
          }
        >
          <Secret
            label='API key'
            value={secret()}
            copyLabel='Copy API key'
            onCopy={() => void copyText(secret(), 'API key', 'key')}
            warning="You won't see this key again. Copy it now and store it somewhere safe."
          />
        </FormDialog>
      )}
    </Show>
  )
}
