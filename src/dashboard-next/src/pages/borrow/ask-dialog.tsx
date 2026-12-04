import { Show, createSignal } from 'solid-js'
import {
  type ShareTermsErrors,
  ShareTermsFields,
  defaultShareTermsValues,
  toShareTerms,
  validateShareTerms,
} from '@/components/share-terms-form'
import { TextField } from '@/components/text-field'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
import { isStatus } from '@/lib/api'
import { errorMessage } from '@/lib/errors'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import {
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import { type Borrowable, useAskForAccess } from './queries'

const MESSAGE_MAX = 500

export function AskDialog(props: { borrowable: Borrowable }) {
  const dialog = useDialog()
  const ask = useAskForAccess()
  const keyFor = useIdempotencyKey()
  const { provider, owner, via } = props.borrowable
  // Each row has one via; asking through a group makes the share the group's.
  const group =
    via.type === 'group'
      ? { id: via.id, name: via.display_name ?? 'you asked through' }
      : null
  // The server refuses an output cap on a ChatGPT (Codex) share.
  const noOutputCap = (provider.kind as string) === 'chatgpt_codex'

  const [values, setValues] = createSignal(
    defaultShareTermsValues(provider.models.map((model) => model.id))
  )
  const [errors, setErrors] = createSignal<ShareTermsErrors>({})
  const [message, setMessage] = createSignal('')
  const [messageError, setMessageError] = createSignal<string>()
  const [rootError, setRootError] = createSignal<string>()

  async function submit(
    event: SubmitEvent & { currentTarget: HTMLFormElement }
  ) {
    event.preventDefault()
    const form = event.currentTarget
    if (ask.isPending) return
    setRootError(undefined)
    const termErrors = validateShareTerms(values())
    const text = message().trim()
    setErrors(termErrors)
    setMessageError(
      text.length > MESSAGE_MAX
        ? 'Message must be 500 characters or fewer.'
        : undefined
    )
    if (Object.keys(termErrors).length > 0 || messageError()) {
      const firstInvalid =
        [...form.querySelectorAll<HTMLElement>('[data-field]')].find(
          (field) => (field.dataset.field ?? '') in termErrors
        ) ?? form.querySelector<HTMLElement>('[name=message]')
      firstInvalid?.focus()
      return
    }

    const body = {
      provider_id: provider.id,
      ...(group ? { group_id: group.id } : {}),
      terms: toShareTerms(values()),
      ...(text ? { message: text } : {}),
    }
    try {
      await ask.mutateAsync({ body, idempotencyKey: keyFor(body) })
      notify({
        variant: 'success',
        title: `Request sent to ${owner.display_name}.`,
      })
      dialog.close()
    } catch (error) {
      setRootError(
        isStatus(error, 404)
          ? `${owner.display_name} no longer shares ${provider.display_name} with you. Close this and refresh.`
          : errorMessage(error)
      )
    }
  }

  return (
    <Dialog size='large'>
      <DialogHeader>
        <DialogTitleGroup
          title={
            <span class='wrap-anywhere'>
              Ask {owner.display_name} for {provider.display_name}
            </span>
          }
          description={`Propose the terms you need. Access starts only after ${owner.display_name} accepts.${
            group
              ? ` If accepted, the share goes to the whole group ${group.name}, not only to you: every member can use ${provider.display_name}.`
              : ''
          }`}
        />
      </DialogHeader>
      <form
        novalidate
        class='contents'
        onSubmit={(event) => void submit(event)}
      >
        <DialogBody>
          {/* The vendored body clips; this scrolls under a fixed footer. */}
          <div class='flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4'>
            <ShareTermsFields
              values={values()}
              setValues={setValues}
              errors={errors()}
              models={provider.models}
              noOutputCap={noOutputCap}
            />
            <TextField
              label='Message (optional)'
              name='message'
              autocomplete='off'
              maxLength={MESSAGE_MAX}
              value={message()}
              onValue={setMessage}
              error={messageError()}
            />
            <Show when={rootError()}>
              <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
                {rootError()}
              </p>
            </Show>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button
            type='submit'
            variant={ask.isPending ? 'loading' : 'contrast'}
            disabled={ask.isPending}
          >
            Send request
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}
