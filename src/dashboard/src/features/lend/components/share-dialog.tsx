import { zodResolver } from '@hookform/resolvers/zod'
import type { components } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from '@/lib/zod'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
import { useFriendOptions, useGroupOptions } from '@/hooks/use-options'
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
import { NativeSelect } from '@/components/ui/native-select'
import { errorMessage } from '@/components/paged-section'
import {
  ShareTermsFields,
  checkSharePeriod,
  defaultShareTermsValues,
  shareTermsShape,
  shareTermsValues,
  toShareTerms,
} from '@/components/share-terms-form'
import { useCreateShare, useProviderIndex, useUpdateShare } from '../api'
import { approvalModeLabels } from '../data/data'

type Share = components['schemas']['Share']
type Model = components['schemas']['Model']

const formSchema = z
  .object({
    ...shareTermsShape,
    providerId: z.string().min(1, 'Choose a provider.'),
    granteeType: z.enum(['user', 'group']),
    granteeId: z.string().min(1, 'Choose a friend or group.'),
    approvalMode: z.enum(['auto', 'ask']),
  })
  .superRefine(checkSharePeriod)
type ShareForm = z.infer<typeof formSchema>

function defaultValues(share: Share | null): ShareForm {
  if (!share) {
    return {
      ...defaultShareTermsValues([]),
      providerId: '',
      granteeType: 'user',
      granteeId: '',
      approvalMode: 'auto',
    }
  }
  return {
    ...shareTermsValues(share.terms),
    providerId: share.provider.id,
    granteeType: share.grantee.type,
    granteeId: share.grantee.id,
    approvalMode: share.approval_mode,
  }
}

type ShareDialogProps = {
  share: Share | null
  onOpenChange: (open: boolean) => void
}

export function ShareDialog({ share, onOpenChange }: ShareDialogProps) {
  const returnFocus = useReturnFocus()
  const providers = useProviderIndex()
  const friends = useFriendOptions()
  const groups = useGroupOptions()
  const create = useCreateShare()
  const update = useUpdateShare()
  const keyFor = useIdempotencyKey()
  const initial = defaultValues(share)
  const form = useForm<ShareForm>({
    resolver: zodResolver(formSchema),
    defaultValues: initial,
  })
  const providerId = useWatch({ control: form.control, name: 'providerId' })
  const granteeType = useWatch({ control: form.control, name: 'granteeType' })
  const models: readonly Model[] =
    providers.get(providerId)?.models ??
    share?.terms.models.map((id) => ({ id })) ??
    []

  const onSubmit = async ({
    providerId,
    granteeType,
    granteeId,
    approvalMode,
    ...termValues
  }: ShareForm) => {
    const terms = toShareTerms(termValues)
    try {
      if (share) {
        await update.mutateAsync({
          shareId: share.id,
          body: {
            ...(termValues.endsOn !== initial.endsOn
              ? { ends_at: terms.ends_at }
              : {}),
            usd_limit: terms.usd_limit ?? null,
            request_limit: terms.request_limit ?? null,
            max_output_tokens: terms.max_output_tokens ?? null,
            models: terms.models,
            approval_mode: approvalMode,
          },
        })
        toast.success(`Share of ${share.provider.display_name} updated.`)
      } else {
        const body = {
          ...terms,
          provider_id: providerId,
          grantee: { type: granteeType, id: granteeId },
          approval_mode: approvalMode,
        }
        const created = await create.mutateAsync({
          body,
          idempotencyKey: keyFor(body),
        })
        toast.success(`${created.provider.display_name} shared.`)
      }
      onOpenChange(false)
    } catch (error) {
      form.setError('root', { message: errorMessage(error) })
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus} className='sm:max-w-2xl'>
        <DialogHeader className='text-start'>
          <DialogTitle>
            {share
              ? `Edit share of ${share.provider.display_name}`
              : 'Share a provider'}
          </DialogTitle>
          <DialogDescription>
            {share
              ? `Shared with ${share.grantee.display_name ?? 'a grantee'}. Tighter limits apply to new requests immediately.`
              : 'Choose who can use it, for how long and up to what limit.'}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            noValidate
            onSubmit={form.handleSubmit(onSubmit)}
            className='flex flex-col gap-4'
          >
            {!share && (
              <>
                <FormField
                  control={form.control}
                  name='providerId'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Provider</FormLabel>
                      <FormControl>
                        <NativeSelect
                          {...field}
                          onChange={(event) => {
                            field.onChange(event)
                            const provider = providers.get(event.target.value)
                            form.setValue(
                              'models',
                              provider?.models.map((model) => model.id) ?? []
                            )
                          }}
                        >
                          <option value=''>Choose a provider</option>
                          {[...providers.values()].map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.display_name}
                            </option>
                          ))}
                        </NativeSelect>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <div className='grid gap-4 sm:grid-cols-2'>
                  <FormField
                    control={form.control}
                    name='granteeType'
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Share with</FormLabel>
                        <FormControl>
                          <NativeSelect
                            {...field}
                            onChange={(event) => {
                              field.onChange(event)
                              form.setValue('granteeId', '')
                            }}
                          >
                            <option value='user'>A friend</option>
                            <option value='group'>A group</option>
                          </NativeSelect>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name='granteeId'
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>
                          {granteeType === 'user' ? 'Friend' : 'Group'}
                        </FormLabel>
                        <FormControl>
                          <NativeSelect {...field}>
                            <option value=''>
                              {granteeType === 'user'
                                ? 'Choose a friend'
                                : 'Choose a group'}
                            </option>
                            {granteeType === 'user'
                              ? friends.data?.map(({ user }) => (
                                  <option key={user.id} value={user.id}>
                                    {user.display_name} (@{user.handle})
                                  </option>
                                ))
                              : groups.data?.map((group) => (
                                  <option key={group.id} value={group.id}>
                                    {group.name}
                                  </option>
                                ))}
                          </NativeSelect>
                        </FormControl>
                        {(granteeType === 'user' ? friends : groups)
                          .isError && (
                          <FormDescription className='text-destructive'>
                            Couldn&apos;t load your{' '}
                            {granteeType === 'user' ? 'friends' : 'groups'}.
                          </FormDescription>
                        )}
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </>
            )}
            <FormField
              control={form.control}
              name='approvalMode'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Approval</FormLabel>
                  <FormControl>
                    <NativeSelect {...field}>
                      <option value='auto'>
                        {approvalModeLabels.auto}: usable right away
                      </option>
                      <option value='ask'>
                        {approvalModeLabels.ask}: each grantee asks first
                      </option>
                    </NativeSelect>
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <ShareTermsFields
              control={form.control}
              models={models}
              showStart={!share}
            />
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
                {share ? 'Save changes' : 'Share'}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
