import { zodResolver } from '@hookform/resolvers/zod'
import { ApiError, type components } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from '@/lib/zod'
import { useGroupOptions } from '@/hooks/use-options'
import { useReturnFocus } from '@/hooks/use-return-focus'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { errorMessage } from '@/components/paged-section'
import {
  isPayPerUse,
  payPerUseKinds,
  providerKindLabels,
} from '@/components/provider-kind'
import { useSaveProvider } from '../api'
import { visibilityLabels } from '../data/data'

type Provider = components['schemas']['Provider']

const MAX_MODELS = 100
const MAX_MODEL_ID = 128
const MAX_GROUPS = 100
const MAX_BASE_URL = 2048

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

function providerSchema(isEdit: boolean) {
  return z
    .object({
      kind: z.enum(payPerUseKinds),
      displayName: z
        .string()
        .trim()
        .min(1, 'Name is required.')
        .max(64, 'Name must be 64 characters or fewer.'),
      baseUrl: z
        .string()
        .trim()
        .max(
          MAX_BASE_URL,
          `Base URL must be ${MAX_BASE_URL} characters or fewer.`
        ),
      credential: z
        .string()
        .trim()
        .max(4096, 'API key must be 4096 characters or fewer.')
        .refine((value) => isEdit || value !== '', 'API key is required.'),
      models: z.string(),
      subscription: z.boolean(),
      visibility: z.enum(['private', 'friends', 'groups']),
      groupIds: z
        .array(z.string())
        .max(MAX_GROUPS, `Choose at most ${MAX_GROUPS} groups.`),
    })
    .superRefine((values, ctx) => {
      if (
        !isEdit &&
        values.kind === 'openai_compatible' &&
        !isHttpUrl(values.baseUrl)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['baseUrl'],
          message: 'Base URL must be a full URL, like https://example.com/v1.',
        })
      }
      const models = parseModels(values.models)
      if (models.length === 0 || models.length > MAX_MODELS) {
        ctx.addIssue({
          code: 'custom',
          path: ['models'],
          message: `Enter between 1 and ${MAX_MODELS} model ids.`,
        })
      }
      if (models.some((model) => model.length > MAX_MODEL_ID)) {
        ctx.addIssue({
          code: 'custom',
          path: ['models'],
          message: `Model ids must be ${MAX_MODEL_ID} characters or fewer.`,
        })
      }
      if (values.visibility === 'groups' && values.groupIds.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['groupIds'],
          message: 'Choose at least one group.',
        })
      }
    })
}
type ProviderForm = z.infer<ReturnType<typeof providerSchema>>

const serverFields: Record<string, keyof ProviderForm> = {
  kind: 'kind',
  display_name: 'displayName',
  base_url: 'baseUrl',
  credential: 'credential',
  models: 'models',
  subscription: 'subscription',
  visibility: 'visibility',
  visible_group_ids: 'groupIds',
}

type ProviderDialogProps = {
  provider: Provider | null
  focusCredential?: boolean
  onOpenChange: (open: boolean) => void
}

export function ProviderDialog({
  provider,
  focusCredential = false,
  onOpenChange,
}: ProviderDialogProps) {
  const returnFocus = useReturnFocus()
  const isEdit = provider !== null
  // OpenCode owns a subscription provider's sign-in, models and plan flag.
  const nameAndVisibilityOnly = isEdit && !isPayPerUse(provider.kind)
  const save = useSaveProvider()
  const groups = useGroupOptions()
  const form = useForm<ProviderForm>({
    resolver: zodResolver(providerSchema(isEdit)),
    defaultValues: {
      kind:
        provider && isPayPerUse(provider.kind) ? provider.kind : 'anthropic',
      displayName: provider?.display_name ?? '',
      baseUrl: provider?.base_url ?? '',
      credential: '',
      models: provider?.models.map((model) => model.id).join(', ') ?? '',
      subscription: provider?.subscription ?? false,
      visibility: provider?.visibility ?? 'private',
      groupIds: provider?.visible_group_ids ?? [],
    },
  })
  const kind = useWatch({ control: form.control, name: 'kind' })
  const visibility = useWatch({
    control: form.control,
    name: 'visibility',
  })

  const onSubmit = async (values: ProviderForm) => {
    const nameAndVisibility = {
      display_name: values.displayName,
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
    try {
      if (nameAndVisibilityOnly) {
        await save.mutateAsync({ id: provider.id, body: nameAndVisibility })
      } else if (isEdit) {
        await save.mutateAsync({
          id: provider.id,
          body: {
            ...shared,
            ...(values.credential ? { credential: values.credential } : {}),
          },
        })
      } else {
        await save.mutateAsync({
          id: null,
          body: {
            ...shared,
            kind: values.kind,
            credential: values.credential,
            ...(values.kind === 'openai_compatible'
              ? { base_url: values.baseUrl }
              : {}),
          },
        })
      }
      toast.success(
        isEdit
          ? `${values.displayName} updated.`
          : `${values.displayName} added.`
      )
      onOpenChange(false)
    } catch (error) {
      const fields = error instanceof ApiError ? error.fields : {}
      let placed = false
      for (const [key, message] of Object.entries(fields)) {
        const name = serverFields[key]
        if (!name) continue
        form.setError(name, { message })
        placed = true
      }
      if (!placed) form.setError('root', { message: errorMessage(error) })
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
        className='sm:max-w-xl'
        onOpenAutoFocus={(event) => {
          returnFocus.onOpenAutoFocus()
          if (!focusCredential) return
          event.preventDefault()
          form.setFocus('credential')
        }}
      >
        <DialogHeader className='text-start'>
          <DialogTitle>
            {isEdit ? `Edit ${provider.display_name}` : 'Add provider'}
          </DialogTitle>
          <DialogDescription>
            The API key is encrypted on the server and never shown again.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            noValidate
            onSubmit={form.handleSubmit(onSubmit)}
            className='flex flex-col gap-4'
          >
            {!isEdit && (
              <FormField
                control={form.control}
                name='kind'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Provider type</FormLabel>
                    <FormControl>
                      <NativeSelect {...field}>
                        {payPerUseKinds.map((value) => (
                          <option key={value} value={value}>
                            {providerKindLabels[value]}
                          </option>
                        ))}
                      </NativeSelect>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            <FormField
              control={form.control}
              name='displayName'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Name</FormLabel>
                  <FormControl>
                    <Input autoComplete='off' maxLength={64} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            {!isEdit && kind === 'openai_compatible' && (
              <FormField
                control={form.control}
                name='baseUrl'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Base URL</FormLabel>
                    <FormControl>
                      <Input
                        type='url'
                        autoComplete='off'
                        placeholder='https://example.com/v1'
                        {...field}
                      />
                    </FormControl>
                    <FormDescription>
                      The API root; requests go to its /chat/completions.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            {!nameAndVisibilityOnly && (
              <>
                <FormField
                  control={form.control}
                  name='credential'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>API key</FormLabel>
                      <FormControl>
                        <Input
                          type='password'
                          autoComplete='off'
                          spellCheck={false}
                          placeholder={
                            isEdit ? 'Leave empty to keep the current key' : ''
                          }
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name='models'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Models</FormLabel>
                      <FormControl>
                        <Input autoComplete='off' {...field} />
                      </FormControl>
                      <FormDescription>
                        Upstream model ids, separated by commas.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={form.control}
                  name='subscription'
                  render={({ field: { value, onChange, ...field } }) => (
                    <FormItem>
                      <div className='flex items-center gap-2'>
                        <FormControl>
                          <input
                            type='checkbox'
                            className='size-4 accent-primary'
                            checked={value}
                            onChange={(event) => onChange(event.target.checked)}
                            {...field}
                          />
                        </FormControl>
                        <FormLabel>Subscription plan</FormLabel>
                      </div>
                      <FormDescription>
                        Usage is valued at API prices for reference; it
                        isn&apos;t what you pay for the plan.
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </>
            )}
            <FormField
              control={form.control}
              name='visibility'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Visible to</FormLabel>
                  <FormControl>
                    <NativeSelect {...field}>
                      {Object.entries(visibilityLabels).map(
                        ([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        )
                      )}
                    </NativeSelect>
                  </FormControl>
                  <FormDescription>
                    Seeing a provider does not let anyone use it; a share does.
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            {visibility === 'groups' && (
              <FormField
                control={form.control}
                name='groupIds'
                render={({ field }) => (
                  <FormItem>
                    <FormControl>
                      <fieldset className='grid gap-2 sm:grid-cols-2'>
                        <legend className='mb-2 text-sm font-medium'>
                          Groups
                        </legend>
                        {groups.isError && (
                          <FormDescription className='text-destructive'>
                            Couldn&apos;t load your groups.
                          </FormDescription>
                        )}
                        {groups.data?.length === 0 && (
                          <p className='text-sm text-muted-foreground'>
                            You are not in any group yet.
                          </p>
                        )}
                        {groups.data?.map((group) => (
                          <label
                            key={group.id}
                            className='flex min-h-8 items-center gap-2 rounded-md border px-3 py-1 text-sm'
                          >
                            <input
                              type='checkbox'
                              className='size-4 accent-primary'
                              checked={field.value.includes(group.id)}
                              onChange={(event) =>
                                field.onChange(
                                  event.target.checked
                                    ? [...field.value, group.id]
                                    : field.value.filter(
                                        (id) => id !== group.id
                                      )
                                )
                              }
                            />
                            {group.name}
                          </label>
                        ))}
                      </fieldset>
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
            {form.formState.errors.root && (
              <p role='alert' className='text-sm text-destructive'>
                {form.formState.errors.root.message}
              </p>
            )}
            <DialogFooter>
              <Button type='submit' disabled={form.formState.isSubmitting}>
                {form.formState.isSubmitting && (
                  <LoaderCircle aria-hidden className='animate-spin' />
                )}
                {isEdit ? 'Save changes' : 'Add provider'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
