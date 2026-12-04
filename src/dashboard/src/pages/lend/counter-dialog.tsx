import { createEffect, createSignal } from 'solid-js'
import type { components } from '@token-splitwise/sdk'
import {
  type ShareTermsErrors,
  ShareTermsFields,
  shareTermsValues,
  toShareTerms,
  validateShareTerms,
} from '@/components/share-terms-form'
import { errorMessage } from '@/lib/errors'
import { blocksOutputCap, isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import { RootError, ScrollBody, focusFirstInvalid } from './fields'
import { useCounterRequest } from './queries'

type Provider = components['schemas']['Provider']
type ShareRequest = components['schemas']['ShareRequest']

const fieldOrder = [
  'startsOn',
  'endsOn',
  'usdLimit',
  'requestLimit',
  'maxOutputTokens',
  'models',
] as const

export function CounterDialog(props: {
  request: ShareRequest
  provider: Provider | undefined
}) {
  const dialog = useDialog()
  const counter = useCounterRequest()
  const [terms, setTerms] = createSignal(shareTermsValues(props.request.terms))
  const [errors, setErrors] = createSignal<ShareTermsErrors>({})
  const [rootError, setRootError] = createSignal<string>()
  const [submitted, setSubmitted] = createSignal(false)
  createEffect(() => {
    if (submitted()) setErrors(validateShareTerms(terms()))
  })
  const requester = props.request.requester.display_name
  const providerName = props.provider?.display_name ?? 'your provider'
  const models =
    props.provider?.models ?? props.request.terms.models.map((id) => ({ id }))

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    const form = event.currentTarget as HTMLFormElement
    if (counter.isPending) return
    setRootError(undefined)
    setSubmitted(true)
    const found = validateShareTerms(terms())
    setErrors(found)
    if (Object.keys(found).length > 0) {
      focusFirstInvalid(form, fieldOrder, found)
      return
    }
    try {
      await counter.mutateAsync({
        requestId: props.request.id,
        terms: toShareTerms(terms()),
      })
      notify({
        variant: 'success',
        title: `Counter-offer sent to ${isolate(requester)}.`,
      })
      dialog.close()
    } catch (error) {
      setRootError(errorMessage(error))
    }
  }

  return (
    <Dialog size='large'>
      <DialogHeader>
        <DialogTitleGroup
          title={
            <>
              Counter <bdi>{requester}</bdi>'s request for{' '}
              <bdi>{providerName}</bdi>
            </>
          }
          description={
            <>
              Propose different terms. Access starts only after{' '}
              <bdi>{requester}</bdi> accepts them.
              {props.request.group && (
                <>
                  {' '}
                  The share then goes to the whole group{' '}
                  <bdi>{props.request.group.name}</bdi>, and every member can
                  use it.
                </>
              )}
            </>
          }
        />
      </DialogHeader>
      <form
        noValidate
        onSubmit={(event) => void submit(event)}
        class='flex min-h-0 w-full flex-1 flex-col'
      >
        <ScrollBody>
          <ShareTermsFields
            values={terms()}
            setValues={setTerms}
            errors={errors()}
            models={models}
            noOutputCap={blocksOutputCap(props.provider?.kind)}
          />
          <RootError message={rootError()} />
        </ScrollBody>
        <DialogFooter>
          <Button
            type='submit'
            variant={counter.isPending ? 'loading' : 'contrast'}
            disabled={counter.isPending}
          >
            Send counter-offer
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}
