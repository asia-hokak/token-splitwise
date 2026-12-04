import { Show, createEffect, createSignal } from 'solid-js'
import { createStore } from 'solid-js/store'
import type { components } from '@token-splitwise/sdk'
import {
  type ShareTermsErrors,
  ShareTermsFields,
  type ShareTermsValues,
  defaultShareTermsValues,
  shareTermsValues,
  toShareTerms,
  validateShareTerms,
} from '@/components/share-terms-form'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
import { useFriendOptions, useGroupOptions } from '@/hooks/use-options'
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
import { approvalModeLabels } from './data'
import { RootError, ScrollBody, SelectField, focusFirstInvalid } from './fields'
import { useCreateShare, useProviderIndex, useUpdateShare } from './queries'

type Share = components['schemas']['Share']
type Model = components['schemas']['Model']
type ApprovalMode = components['schemas']['ApprovalMode']
type GranteeType = components['schemas']['Grantee']['type']
type Option = { id: string; label: string }

type Choices = {
  providerId: string
  granteeType: GranteeType
  granteeId: string
  approvalMode: ApprovalMode
}
type Errors = ShareTermsErrors & { providerId?: string; granteeId?: string }

const fieldOrder = [
  'providerId',
  'granteeId',
  'startsOn',
  'endsOn',
  'usdLimit',
  'requestLimit',
  'maxOutputTokens',
  'models',
] as const

const granteeTypeLabels: Record<GranteeType, string> = {
  user: 'A friend',
  group: 'A group',
}

const approvalOptions: Record<ApprovalMode, string> = {
  auto: `${approvalModeLabels.auto}: usable right away`,
  ask: `${approvalModeLabels.ask}: each grantee asks first`,
}

export function ShareDialog(props: { share: Share | null }) {
  const dialog = useDialog()
  const providers = useProviderIndex()
  const friends = useFriendOptions()
  const groups = useGroupOptions()
  const create = useCreateShare()
  const update = useUpdateShare()
  const keyFor = useIdempotencyKey()
  const share = props.share
  const initialTerms = share
    ? shareTermsValues(share.terms)
    : defaultShareTermsValues([])
  const [terms, setTerms] = createSignal<ShareTermsValues>(initialTerms)
  const [choices, setChoices] = createStore<Choices>({
    providerId: share?.provider.id ?? '',
    granteeType: share?.grantee.type ?? 'user',
    granteeId: share?.grantee.id ?? '',
    approvalMode: share?.approval_mode ?? 'auto',
  })
  const [errors, setErrors] = createSignal<Errors>({})
  const [rootError, setRootError] = createSignal<string>()
  const [submitted, setSubmitted] = createSignal(false)
  const pending = () => create.isPending || update.isPending

  const findErrors = () => {
    const found: Errors = validateShareTerms(terms(), {
      storedStart: share?.terms.starts_at,
    })
    if (!share) {
      if (!choices.providerId) found.providerId = 'Choose a provider.'
      if (!choices.granteeId) found.granteeId = 'Choose a friend or group.'
    }
    return found
  }
  createEffect(() => {
    if (submitted()) setErrors(findErrors())
  })

  const models = (): readonly Model[] =>
    providers().get(choices.providerId)?.models ??
    share?.terms.models.map((id) => ({ id })) ??
    []
  const providerKind = () =>
    share?.provider.kind ?? providers().get(choices.providerId)?.kind
  const providerOptions = (): Option[] =>
    [...providers().values()].map((provider) => ({
      id: provider.id,
      label: provider.display_name,
    }))
  const granteeOptions = (): Option[] =>
    choices.granteeType === 'user'
      ? (friends.data ?? []).map(({ user }) => ({
          id: user.id,
          label: `${isolate(user.display_name)} (@${user.handle})`,
        }))
      : (groups.data ?? []).map((group) => ({
          id: group.id,
          label: group.name,
        }))
  const byId = (options: Option[], id: string) =>
    options.find((option) => option.id === id)

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    const form = event.currentTarget as HTMLFormElement
    if (pending()) return
    setRootError(undefined)
    setSubmitted(true)
    const found = findErrors()
    setErrors(found)
    if (Object.keys(found).length > 0) {
      focusFirstInvalid(form, fieldOrder, found)
      return
    }

    const shareTerms = toShareTerms(terms())
    try {
      if (share) {
        await update.mutateAsync({
          shareId: share.id,
          body: {
            ...(terms().endsOn !== initialTerms.endsOn
              ? { ends_at: shareTerms.ends_at }
              : {}),
            usd_limit: shareTerms.usd_limit ?? null,
            request_limit: shareTerms.request_limit ?? null,
            max_output_tokens: shareTerms.max_output_tokens ?? null,
            models: shareTerms.models,
            approval_mode: choices.approvalMode,
          },
        })
        notify({
          variant: 'success',
          title: `Share of ${share.provider.display_name} updated.`,
        })
      } else {
        const body = {
          ...shareTerms,
          provider_id: choices.providerId,
          grantee: { type: choices.granteeType, id: choices.granteeId },
          approval_mode: choices.approvalMode,
        }
        const created = await create.mutateAsync({
          body,
          idempotencyKey: keyFor(body),
        })
        notify({
          variant: 'success',
          title: `${created.provider.display_name} shared.`,
        })
      }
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
            share
              ? `Edit share of ${share.provider.display_name}`
              : 'Share a provider'
          }
          description={
            share ? (
              <>
                Shared with{' '}
                <bdi>{share.grantee.display_name ?? 'a grantee'}</bdi>. Tighter
                limits apply to new requests immediately.
              </>
            ) : (
              'Choose who can use it, for how long and up to what limit.'
            )
          }
        />
      </DialogHeader>
      <form
        noValidate
        onSubmit={(event) => void submit(event)}
        class='flex min-h-0 w-full flex-1 flex-col'
      >
        <ScrollBody>
          <Show when={!share}>
            <SelectField
              label='Provider'
              field='providerId'
              placeholder='Choose a provider'
              options={providerOptions()}
              current={byId(providerOptions(), choices.providerId)}
              value={(option) => option.id}
              optionLabel={(option) => option.label}
              onSelect={(option) => {
                setChoices('providerId', option.id)
                // Choosing a provider offers all of its models.
                setTerms({
                  ...terms(),
                  models:
                    providers()
                      .get(option.id)
                      ?.models.map((model) => model.id) ?? [],
                })
              }}
              error={errors().providerId}
            />
            <div class='grid gap-4 sm:grid-cols-2'>
              <SelectField
                label='Share with'
                options={['user', 'group'] as GranteeType[]}
                current={choices.granteeType}
                value={(type) => type}
                optionLabel={(type) => granteeTypeLabels[type]}
                onSelect={(type) => {
                  setChoices({ granteeType: type, granteeId: '' })
                }}
              />
              <SelectField
                label={choices.granteeType === 'user' ? 'Friend' : 'Group'}
                field='granteeId'
                placeholder={
                  choices.granteeType === 'user'
                    ? 'Choose a friend'
                    : 'Choose a group'
                }
                options={granteeOptions()}
                current={byId(granteeOptions(), choices.granteeId)}
                value={(option) => option.id}
                optionLabel={(option) => option.label}
                onSelect={(option) => setChoices('granteeId', option.id)}
                description={
                  (choices.granteeType === 'user' ? friends : groups)
                    .isError ? (
                    <span class='text-v2-state-fg-danger'>
                      Couldn't load your{' '}
                      {choices.granteeType === 'user' ? 'friends' : 'groups'}.
                    </span>
                  ) : undefined
                }
                error={errors().granteeId}
              />
            </div>
          </Show>
          <SelectField
            label='Approval'
            options={['auto', 'ask'] as ApprovalMode[]}
            current={choices.approvalMode}
            value={(mode) => mode}
            optionLabel={(mode) => approvalOptions[mode]}
            onSelect={(mode) => setChoices('approvalMode', mode)}
          />
          <ShareTermsFields
            values={terms()}
            setValues={setTerms}
            errors={errors()}
            models={models()}
            showStart={!share}
            noOutputCap={blocksOutputCap(providerKind())}
          />
          <RootError message={rootError()} />
        </ScrollBody>
        <DialogFooter>
          <Button
            type='submit'
            variant={pending() ? 'loading' : 'contrast'}
            disabled={pending()}
          >
            {share ? 'Save changes' : 'Share'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}
