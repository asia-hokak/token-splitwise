import { Show, createEffect, createSignal } from 'solid-js'
import {
  type ShareTermsErrors,
  ShareTermsFields,
  defaultShareTermsValues,
  shareTermsValues,
  toShareTerms,
  validateShareTerms,
} from '@/components/share-terms-form'
import { TextField } from '@/components/text-field'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
import { isStatus } from '@/lib/api'
import { errorMessage, serverFieldErrors } from '@/lib/errors'
import { blocksOutputCap, isolate } from '@/lib/format'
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

type Errors = ShareTermsErrors & { message?: string }
type Share = NonNullable<Borrowable['share']>

// A usable share has started, so its start is not asked again. Only models
// the provider still lists can be ticked.
export function valuesFromShare(
  share: Share,
  models: Borrowable['provider']['models']
) {
  return {
    ...shareTermsValues(share.terms),
    startsOn: '',
    models: models
      .map((model) => model.id)
      .filter((id) => share.terms.models.includes(id)),
  }
}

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
  const noOutputCap = blocksOutputCap(provider.kind)
  // Asking again on a usable share starts from its terms.
  const current = props.borrowable.usable ? props.borrowable.share : undefined

  const [values, setValues] = createSignal(
    current
      ? valuesFromShare(current, provider.models)
      : defaultShareTermsValues(provider.models.map((model) => model.id))
  )
  const [message, setMessage] = createSignal('')
  const [errors, setErrors] = createSignal<Errors>({})
  const [rootError, setRootError] = createSignal<string>()
  const [submitted, setSubmitted] = createSignal(false)

  const findErrors = (): Errors => ({
    ...validateShareTerms(values()),
    ...(message().trim().length > MESSAGE_MAX
      ? { message: 'Message must be 500 characters or fewer.' }
      : {}),
  })
  createEffect(() => {
    if (submitted()) setErrors(findErrors())
  })

  async function submit(
    event: SubmitEvent & { currentTarget: HTMLFormElement }
  ) {
    event.preventDefault()
    const form = event.currentTarget
    if (ask.isPending) return
    setRootError(undefined)
    setSubmitted(true)
    const found = findErrors()
    setErrors(found)
    if (Object.keys(found).length > 0) {
      const firstInvalid = [
        ...form.querySelectorAll<HTMLElement>('[data-field]'),
      ].find((field) => (field.dataset.field ?? '') in found)
      firstInvalid?.focus()
      return
    }

    const text = message().trim()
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
        title: `Request sent to ${isolate(owner.display_name)}.`,
      })
      dialog.close()
    } catch (error) {
      const fields = serverFieldErrors(error, ['message'] as const)
      if (fields.message) {
        setErrors((current) => ({ ...current, ...fields }))
        form.querySelector<HTMLElement>('[data-field="message"]')?.focus()
        return
      }
      setRootError(
        isStatus(error, 404)
          ? `${isolate(owner.display_name)} no longer shares ${isolate(provider.display_name)} with you. Close this and refresh.`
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
              Ask <bdi>{owner.display_name}</bdi> for{' '}
              <bdi>{provider.display_name}</bdi>
            </span>
          }
          description={
            <>
              Propose the terms you need.{' '}
              {current
                ? 'Your current share stays active; the new one starts only after'
                : 'Access starts only after'}{' '}
              <bdi>{owner.display_name}</bdi> accepts.
              {group && (
                <>
                  {' '}
                  If accepted, the share goes to the whole group{' '}
                  <bdi>{group.name}</bdi>, not only to you: every member can use{' '}
                  <bdi>{provider.display_name}</bdi>.
                </>
              )}
            </>
          }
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
              class='w-full'
              label='Message (optional)'
              name='message'
              autocomplete='off'
              maxLength={MESSAGE_MAX}
              data-field='message'
              value={message()}
              onValue={setMessage}
              error={errors().message}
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
