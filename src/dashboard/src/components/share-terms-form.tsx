import { type components, parsePositiveAmount } from '@token-splitwise/sdk'
import {
  type Control,
  type FieldValues,
  type Path,
  type RefCallBack,
} from 'react-hook-form'
import { z } from '@/lib/zod'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'

type ShareTerms = components['schemas']['ShareTerms']
type Model = components['schemas']['Model']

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

// Optional field: empty means no cap. Bounds follow ShareTermsFields in
// contracts/openapi.yaml (minimum 1, inclusive maximum).
function optionalWholeNumber(max: number, message: string) {
  return z
    .string()
    .trim()
    .refine(
      (value) =>
        value === '' || (WHOLE_NUMBER.test(value) && Number(value) <= max),
      message
    )
}

export const shareTermsShape = {
  startsOn: z
    .string()
    .refine(
      (value) => value === '' || isRealDate(value),
      'Start date is not a valid date.'
    ),
  endsOn: z
    .string()
    .regex(DATE, 'End date is required.')
    .refine(
      (value) => !DATE.test(value) || isRealDate(value),
      'End date is not a valid date.'
    ),
  usdLimit: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || isPositiveAmount(value),
      'USD limit must be above zero, under one billion, with at most 9 decimals.'
    ),
  requestLimit: optionalWholeNumber(
    1_000_000_000,
    'Request limit must be a whole number from 1 to 1,000,000,000.'
  ),
  maxOutputTokens: optionalWholeNumber(
    1_000_000,
    'Output token cap must be a whole number from 1 to 1,000,000.'
  ),
  models: z
    .array(
      z.string().min(1).max(128, 'Model ids must be 128 characters or fewer.')
    )
    .min(1, 'Choose at least one model.')
    .max(100, 'Choose at most 100 models.'),
}

export type ShareTermsValues = z.infer<z.ZodObject<typeof shareTermsShape>>

function localDate(date: Date) {
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Dates are compared as yyyy-mm-dd strings, which sort chronologically.
export function checkSharePeriod(
  values: Pick<ShareTermsValues, 'startsOn' | 'endsOn'>,
  ctx: z.RefinementCtx
) {
  const today = localDate(new Date())
  if (isRealDate(values.endsOn) && values.endsOn < today) {
    ctx.addIssue({
      code: 'custom',
      path: ['endsOn'],
      message: 'End date must be today or later.',
    })
  }
  if (
    isRealDate(values.startsOn) &&
    isRealDate(values.endsOn) &&
    values.endsOn < values.startsOn
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['endsOn'],
      message: 'End date must be on or after the start date.',
    })
  }
}

function startOfDay(date: string) {
  return new Date(`${date}T00:00:00`).toISOString()
}

function endOfDay(date: string) {
  return new Date(`${date}T23:59:59.999`).toISOString()
}

export function toShareTerms(values: ShareTermsValues): ShareTerms {
  return {
    ...(values.startsOn ? { starts_at: startOfDay(values.startsOn) } : {}),
    ends_at: endOfDay(values.endsOn),
    ...(values.usdLimit
      ? { usd_limit: { amount: values.usdLimit, currency: 'USD' } }
      : {}),
    ...(values.requestLimit
      ? { request_limit: Number.parseInt(values.requestLimit, 10) }
      : {}),
    ...(values.maxOutputTokens
      ? { max_output_tokens: Number.parseInt(values.maxOutputTokens, 10) }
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

type ShareTermsFieldsProps<T extends FieldValues> = {
  control: Control<T>
  models: readonly Model[]
  showStart?: boolean
}

// The form's values must extend ShareTermsValues; react-hook-form cannot
// express that constraint on a generic Path, hence the casts to Path<T>.
export function ShareTermsFields<T extends FieldValues>({
  control,
  models,
  showStart = true,
}: ShareTermsFieldsProps<T>) {
  const name = (field: keyof ShareTermsValues) => field as Path<T>

  return (
    <>
      <div className='grid gap-4 sm:grid-cols-2'>
        {showStart && (
          <FormField
            control={control}
            name={name('startsOn')}
            render={({ field }) => (
              <FormItem>
                <FormLabel>Starts on</FormLabel>
                <FormControl>
                  <Input type='date' {...field} />
                </FormControl>
                <FormDescription>Leave empty to start now.</FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        <FormField
          control={control}
          name={name('endsOn')}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Ends on</FormLabel>
              <FormControl>
                <Input type='date' {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </div>
      <div className='grid gap-4 sm:grid-cols-3'>
        <FormField
          control={control}
          name={name('usdLimit')}
          render={({ field }) => (
            <FormItem>
              <FormLabel>USD limit</FormLabel>
              <FormControl>
                <Input inputMode='decimal' placeholder='No cap' {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={control}
          name={name('requestLimit')}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Request limit</FormLabel>
              <FormControl>
                <Input inputMode='numeric' placeholder='No cap' {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={control}
          name={name('maxOutputTokens')}
          render={({ field }) => (
            <FormItem>
              <FormLabel>Output tokens per request</FormLabel>
              <FormControl>
                <Input inputMode='numeric' placeholder='No cap' {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
      </div>
      <FormField
        control={control}
        name={name('models')}
        render={({ field }) => (
          <FormItem>
            <ModelCheckboxes
              models={models}
              selected={field.value}
              onChange={field.onChange}
              firstRef={field.ref}
            />
            <FormMessage />
          </FormItem>
        )}
      />
    </>
  )
}

type ModelCheckboxesProps = {
  models: readonly Model[]
  selected: string[]
  onChange: (models: string[]) => void
  firstRef: RefCallBack
}

// The error goes on each checkbox, not the fieldset, which cannot carry
// aria-invalid. firstRef lets react-hook-form focus a checkbox on a failed
// submit.
function ModelCheckboxes({
  models,
  selected,
  onChange,
  firstRef,
}: ModelCheckboxesProps) {
  const { error, formMessageId } = useFormField()
  const toggle = (id: string, checked: boolean) =>
    onChange(
      checked
        ? models
            .map((model) => model.id)
            .filter((modelId) => modelId === id || selected.includes(modelId))
        : selected.filter((modelId) => modelId !== id)
    )

  return (
    <fieldset className='grid gap-2 sm:grid-cols-2'>
      <legend className='mb-2 text-sm font-medium'>Models</legend>
      {models.map((model, index) => (
        <label
          key={model.id}
          className='flex min-h-9 items-center gap-2 rounded-md border px-3 py-2 text-sm'
        >
          <input
            ref={index === 0 ? firstRef : undefined}
            type='checkbox'
            className='size-4 accent-primary'
            checked={selected.includes(model.id)}
            onChange={(event) => toggle(model.id, event.target.checked)}
            aria-invalid={!!error}
            aria-describedby={error ? formMessageId : undefined}
          />
          <span className='break-all'>{model.display_name ?? model.id}</span>
        </label>
      ))}
    </fieldset>
  )
}
