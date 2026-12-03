import { type components, fromNano, parseAmount } from '@token-splitwise/sdk'
import { type Control, type FieldValues, type Path } from 'react-hook-form'
import { z } from 'zod'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'

type ShareTerms = components['schemas']['ShareTerms']
type Model = components['schemas']['Model']

const POSITIVE_INTEGER = /^[1-9][0-9]{0,8}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

function isPositiveAmount(value: string) {
  try {
    return parseAmount(value) > 0n
  } catch {
    return false
  }
}

export const shareTermsShape = {
  startsOn: z.string(),
  endsOn: z.string().regex(DATE, 'End date is required.'),
  usdLimit: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || isPositiveAmount(value),
      'USD limit must be an amount greater than zero, like 5 or 12.50.'
    ),
  requestLimit: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || POSITIVE_INTEGER.test(value),
      'Request limit must be a whole number greater than zero.'
    ),
  maxOutputTokens: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || POSITIVE_INTEGER.test(value),
      'Output token cap must be a whole number greater than zero.'
    ),
  models: z.array(z.string()).min(1, 'Choose at least one model.'),
}

export type ShareTermsValues = {
  startsOn: string
  endsOn: string
  usdLimit: string
  requestLimit: string
  maxOutputTokens: string
  models: string[]
}

export function localDate(date: Date) {
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// Dates are compared as yyyy-mm-dd strings, which sort chronologically.
export function checkSharePeriod(
  values: Pick<ShareTermsValues, 'startsOn' | 'endsOn'>,
  ctx: z.RefinementCtx,
  today = localDate(new Date())
) {
  if (values.endsOn && values.endsOn < today) {
    ctx.addIssue({
      code: 'custom',
      path: ['endsOn'],
      message: 'End date must be today or later.',
    })
  }
  if (values.startsOn && values.endsOn && values.endsOn < values.startsOn) {
    ctx.addIssue({
      code: 'custom',
      path: ['endsOn'],
      message: 'End date must be on or after the start date.',
    })
  }
}

export const shareTermsSchema = z
  .object(shareTermsShape)
  .superRefine(checkSharePeriod)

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
      ? { usd_limit: fromNano(parseAmount(values.usdLimit.trim())) }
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
        render={({ field }) => {
          const selected: string[] = field.value
          const toggle = (id: string, checked: boolean) =>
            field.onChange(
              checked
                ? models
                    .map((model) => model.id)
                    .filter(
                      (modelId) => modelId === id || selected.includes(modelId)
                    )
                : selected.filter((modelId) => modelId !== id)
            )
          return (
            <FormItem>
              <FormControl>
                <fieldset className='grid gap-2 sm:grid-cols-2'>
                  <legend className='mb-2 text-sm font-medium'>Models</legend>
                  {models.map((model) => (
                    <label
                      key={model.id}
                      className='flex min-h-9 items-center gap-2 rounded-md border px-3 py-2 text-sm'
                    >
                      <input
                        type='checkbox'
                        className='size-4 accent-primary'
                        checked={selected.includes(model.id)}
                        onChange={(event) =>
                          toggle(model.id, event.target.checked)
                        }
                      />
                      <span className='break-all'>
                        {model.display_name ?? model.id}
                      </span>
                    </label>
                  ))}
                </fieldset>
              </FormControl>
              <FormMessage />
            </FormItem>
          )
        }}
      />
    </>
  )
}
