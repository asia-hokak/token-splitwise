import { For, Show, createEffect, createSignal, createUniqueId } from 'solid-js'
import { createStore } from 'solid-js/store'
import { ApiError, type components } from '@token-splitwise/sdk'
import { TextField } from '@/components/text-field'
import { useGroupOptions } from '@/hooks/use-options'
import { errorMessage } from '@/lib/errors'
import { providerKindLabels } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Checkbox } from '@/vendor/opencode-ui/src/forms/checkbox/checkbox'
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import {
  type PayPerUseKind,
  isPayPerUse,
  payPerUseKinds,
  visibilityLabels,
} from './data'
import {
  FieldError,
  RootError,
  ScrollBody,
  SelectField,
  focusFirstInvalid,
} from './fields'
import { useSaveProvider } from './queries'

type Provider = components['schemas']['Provider']
type ProviderVisibility = components['schemas']['ProviderVisibility']

const MAX_MODELS = 100
const MAX_MODEL_ID = 128
const MAX_GROUPS = 100
const MAX_BASE_URL = 2048

type Values = {
  kind: PayPerUseKind
  displayName: string
  baseUrl: string
  credential: string
  models: string
  subscription: boolean
  visibility: ProviderVisibility
  groupIds: string[]
}
type Field = keyof Values

const fieldOrder: Field[] = [
  'kind',
  'displayName',
  'baseUrl',
  'credential',
  'models',
  'subscription',
  'visibility',
  'groupIds',
]

const serverFields: Record<string, Field> = {
  kind: 'kind',
  display_name: 'displayName',
  base_url: 'baseUrl',
  credential: 'credential',
  models: 'models',
  subscription: 'subscription',
  visibility: 'visibility',
  visible_group_ids: 'groupIds',
}

function parseModels(text: string) {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))]
}

function isHttpUrl(value: string) {
  try {
    const { protocol } = new URL(value)
    return protocol === 'https:' || protocol === 'http:'
  } catch {
    return false
  }
}

function validate(
  values: Values,
  mode: { isEdit: boolean; nameAndVisibilityOnly: boolean }
) {
  const errors: Partial<Record<Field, string>> = {}
  const name = values.displayName.trim()
  if (!name) errors.displayName = 'Name is required.'
  else if (name.length > 64)
    errors.displayName = 'Name must be 64 characters or fewer.'
  if (values.visibility === 'groups' && values.groupIds.length === 0)
    errors.groupIds = 'Choose at least one group.'
  else if (values.groupIds.length > MAX_GROUPS)
    errors.groupIds = `Choose at most ${MAX_GROUPS} groups.`
  if (mode.nameAndVisibilityOnly) return errors

  const baseUrl = values.baseUrl.trim()
  if (baseUrl.length > MAX_BASE_URL)
    errors.baseUrl = `Base URL must be ${MAX_BASE_URL} characters or fewer.`
  else if (
    !mode.isEdit &&
    values.kind === 'openai_compatible' &&
    !isHttpUrl(baseUrl)
  )
    errors.baseUrl = 'Base URL must be a full URL, like https://example.com/v1.'
  const credential = values.credential.trim()
  if (credential.length > 4096)
    errors.credential = 'API key must be 4096 characters or fewer.'
  else if (!mode.isEdit && !credential)
    errors.credential = 'API key is required.'
  const models = parseModels(values.models)
  if (models.length === 0 || models.length > MAX_MODELS)
    errors.models = `Enter between 1 and ${MAX_MODELS} model ids.`
  else if (models.some((model) => model.length > MAX_MODEL_ID))
    errors.models = `Model ids must be ${MAX_MODEL_ID} characters or fewer.`
  return errors
}

export function ProviderDialog(props: {
  provider: Provider | null
  focusCredential?: boolean
}) {
  const dialog = useDialog()
  const save = useSaveProvider()
  const groups = useGroupOptions()
  const groupsErrorId = createUniqueId()
  const subscriptionErrorId = createUniqueId()
  const provider = props.provider
  const isEdit = provider !== null
  // OpenCode owns a subscription provider's sign-in, models and plan flag.
  const nameAndVisibilityOnly = isEdit && !isPayPerUse(provider.kind)
  const [values, setValues] = createStore<Values>({
    kind: provider && isPayPerUse(provider.kind) ? provider.kind : 'anthropic',
    displayName: provider?.display_name ?? '',
    baseUrl: provider?.base_url ?? '',
    credential: '',
    models: provider?.models.map((model) => model.id).join(', ') ?? '',
    subscription: provider?.subscription ?? false,
    visibility: provider?.visibility ?? 'private',
    groupIds: provider?.visible_group_ids ?? [],
  })
  const [errors, setErrors] = createSignal<Partial<Record<Field, string>>>({})
  const [rootError, setRootError] = createSignal<string>()
  const [submitted, setSubmitted] = createSignal(false)
  const findErrors = () => validate(values, { isEdit, nameAndVisibilityOnly })
  createEffect(() => {
    if (submitted()) setErrors(findErrors())
  })

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    const form = event.currentTarget as HTMLFormElement
    if (save.isPending) return
    setRootError(undefined)
    const showErrors = (found: Partial<Record<Field, string>>) => {
      setErrors(found)
      focusFirstInvalid(form, fieldOrder, found)
    }
    setSubmitted(true)
    const found = findErrors()
    showErrors(found)
    if (Object.keys(found).length > 0) return

    const displayName = values.displayName.trim()
    const nameAndVisibility = {
      display_name: displayName,
      visibility: values.visibility,
      ...(values.visibility === 'groups'
        ? { visible_group_ids: values.groupIds }
        : {}),
    }
    const shared = {
      ...nameAndVisibility,
      models: parseModels(values.models),
      subscription: values.subscription,
    }
    const credential = values.credential.trim()
    try {
      if (nameAndVisibilityOnly) {
        await save.mutateAsync({ id: provider.id, body: nameAndVisibility })
      } else if (isEdit) {
        await save.mutateAsync({
          id: provider.id,
          body: { ...shared, ...(credential ? { credential } : {}) },
        })
      } else {
        await save.mutateAsync({
          id: null,
          body: {
            ...shared,
            kind: values.kind,
            credential,
            ...(values.kind === 'openai_compatible'
              ? { base_url: values.baseUrl.trim() }
              : {}),
          },
        })
      }
      notify({
        variant: 'success',
        title: isEdit ? `${displayName} updated.` : `${displayName} added.`,
      })
      dialog.close()
    } catch (error) {
      const placed: Partial<Record<Field, string>> = {}
      if (error instanceof ApiError) {
        for (const [key, message] of Object.entries(error.fields)) {
          const field = serverFields[key]
          if (field) placed[field] = message
        }
      }
      if (Object.keys(placed).length > 0) showErrors(placed)
      else setRootError(errorMessage(error))
    }
  }

  const toggleGroup = (id: string, on: boolean) =>
    setValues('groupIds', (ids) =>
      on ? [...ids, id] : ids.filter((other) => other !== id)
    )

  return (
    <Dialog size='tall'>
      <DialogHeader>
        <DialogTitleGroup
          title={isEdit ? `Edit ${provider.display_name}` : 'Add provider'}
          description='The API key is encrypted on the server and never shown again.'
        />
      </DialogHeader>
      <form
        noValidate
        onSubmit={(event) => void submit(event)}
        class='flex min-h-0 w-full flex-1 flex-col'
      >
        <ScrollBody>
          <Show when={!isEdit}>
            <SelectField
              label='Provider type'
              field='kind'
              options={[...payPerUseKinds]}
              current={values.kind}
              value={(kind) => kind}
              optionLabel={(kind) => providerKindLabels[kind]}
              onSelect={(kind) => setValues('kind', kind)}
              error={errors().kind}
            />
          </Show>
          <TextField
            class='w-full'
            label='Name'
            data-field='displayName'
            autocomplete='off'
            maxLength={64}
            value={values.displayName}
            onValue={(value) => setValues('displayName', value)}
            error={errors().displayName}
          />
          <Show when={!isEdit && values.kind === 'openai_compatible'}>
            <TextField
              class='w-full'
              label='Base URL'
              data-field='baseUrl'
              type='url'
              autocomplete='off'
              placeholder='https://example.com/v1'
              description='The API root; requests go to its /chat/completions.'
              value={values.baseUrl}
              onValue={(value) => setValues('baseUrl', value)}
              error={errors().baseUrl}
            />
          </Show>
          <Show when={!nameAndVisibilityOnly}>
            <TextField
              class='w-full'
              label='API key'
              data-field='credential'
              type='password'
              autocomplete='off'
              spellcheck={false}
              autofocus={props.focusCredential}
              placeholder={isEdit ? 'Leave empty to keep the current key' : ''}
              value={values.credential}
              onValue={(value) => setValues('credential', value)}
              error={errors().credential}
            />
            <TextField
              class='w-full'
              label='Models'
              data-field='models'
              autocomplete='off'
              description='Upstream model ids, separated by commas.'
              value={values.models}
              onValue={(value) => setValues('models', value)}
              error={errors().models}
            />
            <div class='flex flex-col gap-1' data-field='subscription'>
              <Checkbox
                appearance='compact'
                checked={values.subscription}
                onChange={(on: boolean) => setValues('subscription', on)}
                description="Usage is valued at API prices for reference; it isn't what you pay for the plan."
                validationState={errors().subscription ? 'invalid' : 'valid'}
              >
                Subscription plan
              </Checkbox>
              <FieldError
                id={subscriptionErrorId}
                message={errors().subscription}
              />
            </div>
          </Show>
          <SelectField
            label='Visible to'
            field='visibility'
            options={Object.keys(visibilityLabels) as ProviderVisibility[]}
            current={values.visibility}
            value={(visibility) => visibility}
            optionLabel={(visibility) => visibilityLabels[visibility]}
            onSelect={(visibility) => setValues('visibility', visibility)}
            description='Seeing a provider does not let anyone use it; a share does.'
            error={errors().visibility}
          />
          <Show when={values.visibility === 'groups'}>
            <fieldset
              data-field='groupIds'
              class='flex flex-col gap-2'
              aria-describedby={errors().groupIds ? groupsErrorId : undefined}
            >
              <legend class='mb-2 text-[13px] font-medium text-v2-text-text-base'>
                Groups
              </legend>
              <Show when={groups.isError}>
                <p class='text-[12px] text-v2-state-fg-danger'>
                  Couldn't load your groups.
                </p>
              </Show>
              <Show when={groups.data?.length === 0}>
                <p class='text-[13px] text-v2-text-text-muted'>
                  You are not in any group yet.
                </p>
              </Show>
              <div class='grid gap-2 sm:grid-cols-2'>
                <For each={groups.data}>
                  {(group) => (
                    <Checkbox
                      appearance='compact'
                      checked={values.groupIds.includes(group.id)}
                      onChange={(on: boolean) => toggleGroup(group.id, on)}
                    >
                      {group.name}
                    </Checkbox>
                  )}
                </For>
              </div>
              <FieldError id={groupsErrorId} message={errors().groupIds} />
            </fieldset>
          </Show>
          <RootError message={rootError()} />
        </ScrollBody>
        <DialogFooter>
          <Button
            type='submit'
            variant={save.isPending ? 'loading' : 'contrast'}
            disabled={save.isPending}
          >
            {isEdit ? 'Save changes' : 'Add provider'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}
