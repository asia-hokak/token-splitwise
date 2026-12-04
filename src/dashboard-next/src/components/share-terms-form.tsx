import { For, Show, createEffect, createUniqueId } from 'solid-js'
import { type components, parsePositiveAmount } from '@token-splitwise/sdk'
import { TextField } from '@/components/text-field'

type ShareTerms = components['schemas']['ShareTerms']
type Model = components['schemas']['Model']

export type ShareTermsValues = {
  startsOn: string
  endsOn: string
  usdLimit: string
  requestLimit: string
  maxOutputTokens: string
  models: string[]
}
export type ShareTermsField = keyof ShareTermsValues
export type ShareTermsErrors = Partial<Record<ShareTermsField, string>>

const DATE = /^\d{4}-\d{2}-\d{2}$/
const WHOLE_NUMBER = /^[1-9][0-9]{0,9}$/

// Date parsing rolls 2026-02-30 over to 2 March, so a date must round-trip.
function isRealDate(value: string) {
  if (!DATE.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  )
}

function isPositiveAmount(value: string) {
  try {
    parsePositiveAmount(value)
    return true
  } catch {
    return false
  }
}

// Empty means no cap. Bounds follow ShareTermsFields in contracts/openapi.yaml.
function isOptionalWholeNumber(value: string, max: number) {
  const trimmed = value.trim()
  return (
    trimmed === '' || (WHOLE_NUMBER.test(trimmed) && Number(trimmed) <= max)
  )
}

function localDate(date: Date) {
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// storedStart: the starts_at (ISO) of a share being edited, for a form that
// does not show its start. Dates compare as yyyy-mm-dd strings, which sort
// chronologically.
export function validateShareTerms(
  values: ShareTermsValues,
  options: { storedStart?: string } = {}
): ShareTermsErrors {
  const errors: ShareTermsErrors = {}
  const start =
    values.startsOn ||
    (options.storedStart ? localDate(new Date(options.storedStart)) : '')

  if (values.startsOn !== '' && !isRealDate(values.startsOn))
    errors.startsOn = 'Start date is not a valid date.'

  if (!DATE.test(values.endsOn)) errors.endsOn = 'End date is required.'
  else if (!isRealDate(values.endsOn))
    errors.endsOn = 'End date is not a valid date.'
  else if (values.endsOn < localDate(new Date()))
    errors.endsOn = 'End date must be today or later.'
  else if (isRealDate(start) && values.endsOn < start)
    errors.endsOn = 'End date must be on or after the start date.'

  const usdLimit = values.usdLimit.trim()
  if (usdLimit !== '' && !isPositiveAmount(usdLimit))
    errors.usdLimit =
      'USD limit must be above zero, under one billion, with at most 9 decimals.'

  if (!isOptionalWholeNumber(values.requestLimit, 1_000_000_000))
    errors.requestLimit =
      'Request limit must be a whole number from 1 to 1,000,000,000.'

  if (!isOptionalWholeNumber(values.maxOutputTokens, 1_000_000))
    errors.maxOutputTokens =
      'Output token cap must be a whole number from 1 to 1,000,000.'

  if (values.models.length === 0) errors.models = 'Choose at least one model.'
  else if (values.models.length > 100)
    errors.models = 'Choose at most 100 models.'
  else if (values.models.some((id) => id.length > 128))
    errors.models = 'Model ids must be 128 characters or fewer.'

  return errors
}

function startOfDay(date: string) {
  return new Date(`${date}T00:00:00`).toISOString()
}

function endOfDay(date: string) {
  return new Date(`${date}T23:59:59.999`).toISOString()
}

// Call only with values validateShareTerms accepted.
export function toShareTerms(values: ShareTermsValues): ShareTerms {
  const usdLimit = values.usdLimit.trim()
  const requestLimit = values.requestLimit.trim()
  const maxOutputTokens = values.maxOutputTokens.trim()
  return {
    ...(values.startsOn ? { starts_at: startOfDay(values.startsOn) } : {}),
    ends_at: endOfDay(values.endsOn),
    ...(usdLimit ? { usd_limit: { amount: usdLimit, currency: 'USD' } } : {}),
    ...(requestLimit
      ? { request_limit: Number.parseInt(requestLimit, 10) }
      : {}),
    ...(maxOutputTokens
      ? { max_output_tokens: Number.parseInt(maxOutputTokens, 10) }
      : {}),
    models: values.models,
  }
}

export function shareTermsValues(terms: ShareTerms): ShareTermsValues {
  return {
    startsOn: terms.starts_at ? localDate(new Date(terms.starts_at)) : '',
    endsOn: localDate(new Date(terms.ends_at)),
    usdLimit: terms.usd_limit?.amount ?? '',
    requestLimit: terms.request_limit?.toString() ?? '',
    maxOutputTokens: terms.max_output_tokens?.toString() ?? '',
    models: terms.models,
  }
}

export function defaultShareTermsValues(models: string[]): ShareTermsValues {
  const inThirtyDays = new Date()
  inThirtyDays.setDate(inThirtyDays.getDate() + 30)
  return {
    startsOn: '',
    endsOn: localDate(inThirtyDays),
    usdLimit: '',
    requestLimit: '',
    maxOutputTokens: '',
    models,
  }
}

// The fields of a share's terms. The caller owns the values and the errors
// (from validateShareTerms) and focuses the first invalid field on submit;
// the first model checkbox carries data-field='models' for that.
// noOutputCap hides the output token cap and keeps it empty, for providers
// that refuse one (ChatGPT (Codex)).
export function ShareTermsFields(props: {
  values: ShareTermsValues
  setValues: (values: ShareTermsValues) => void
  errors: ShareTermsErrors
  models: readonly Model[]
  showStart?: boolean
  disabledFields?: ShareTermsField[]
  noOutputCap?: boolean
}) {
  const set = (field: Exclude<ShareTermsField, 'models'>, value: string) =>
    props.setValues({ ...props.values, [field]: value })
  const disabled = (field: ShareTermsField) =>
    props.disabledFields?.includes(field) ?? false

  createEffect(() => {
    if (props.noOutputCap && props.values.maxOutputTokens !== '')
      set('maxOutputTokens', '')
  })

  const text = (
    field: Exclude<ShareTermsField, 'models'>,
    label: string,
    extra: { type?: string; inputMode?: 'decimal' | 'numeric' } = {}
  ) => (
    <TextField
      class='w-full'
      label={label}
      name={field}
      data-field={field}
      type={extra.type}
      inputMode={extra.inputMode}
      placeholder={extra.type ? undefined : 'No cap'}
      value={props.values[field]}
      onValue={(value) => set(field, value)}
      error={props.errors[field]}
      disabled={disabled(field)}
    />
  )

  return (
    <>
      <div class='grid gap-4 sm:grid-cols-2'>
        <Show when={props.showStart ?? true}>
          <TextField
            class='w-full'
            label='Starts on'
            name='startsOn'
            data-field='startsOn'
            type='date'
            description='Leave empty to start now.'
            value={props.values.startsOn}
            onValue={(value) => set('startsOn', value)}
            error={props.errors.startsOn}
            disabled={disabled('startsOn')}
          />
        </Show>
        {text('endsOn', 'Ends on', { type: 'date' })}
      </div>
      <div
        class='grid gap-4'
        classList={{
          'sm:grid-cols-3': !props.noOutputCap,
          'sm:grid-cols-2': props.noOutputCap,
        }}
      >
        {text('usdLimit', 'USD limit', { inputMode: 'decimal' })}
        {text('requestLimit', 'Request limit', { inputMode: 'numeric' })}
        <Show when={!props.noOutputCap}>
          {text('maxOutputTokens', 'Output tokens per request', {
            inputMode: 'numeric',
          })}
        </Show>
      </div>
      <ModelCheckboxes
        models={props.models}
        selected={props.values.models}
        onChange={(models) => props.setValues({ ...props.values, models })}
        error={props.errors.models}
        disabled={disabled('models')}
      />
    </>
  )
}

// The error goes on each checkbox, not the fieldset, which cannot carry
// aria-invalid.
function ModelCheckboxes(props: {
  models: readonly Model[]
  selected: string[]
  onChange: (models: string[]) => void
  error?: string
  disabled: boolean
}) {
  const errorId = createUniqueId()
  // Keeps the provider's model order whatever order they were ticked in.
  const toggle = (id: string, checked: boolean) =>
    props.onChange(
      checked
        ? props.models
            .map((model) => model.id)
            .filter(
              (modelId) => modelId === id || props.selected.includes(modelId)
            )
        : props.selected.filter((modelId) => modelId !== id)
    )

  return (
    <div class='flex flex-col gap-2'>
      <fieldset class='grid gap-2 sm:grid-cols-2' disabled={props.disabled}>
        <legend class='mb-2 text-[13px] font-medium text-v2-text-text-base'>
          Models
        </legend>
        <For each={props.models}>
          {(model, index) => (
            <label class='flex min-h-8 items-center gap-2 rounded-[6px] border border-v2-border-border-base px-3 py-1 text-[13px] text-v2-text-text-base'>
              <input
                type='checkbox'
                class='size-4 shrink-0 accent-v2-text-text-base'
                data-field={index() === 0 ? 'models' : undefined}
                checked={props.selected.includes(model.id)}
                onChange={(event) =>
                  toggle(model.id, event.currentTarget.checked)
                }
                aria-invalid={props.error ? true : undefined}
                aria-describedby={props.error ? errorId : undefined}
              />
              <span class='break-all'>{model.display_name ?? model.id}</span>
            </label>
          )}
        </For>
      </fieldset>
      <Show when={props.error}>
        <p id={errorId} class='text-[12px] leading-4 text-v2-state-fg-danger'>
          {props.error}
        </p>
      </Show>
    </div>
  )
}
