import { zodResolver } from '@hookform/resolvers/zod'
import type { components } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { isStatus } from '@/lib/api'
import { z } from '@/lib/zod'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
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
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { errorMessage } from '@/components/paged-section'
import {
  ShareTermsFields,
  checkSharePeriod,
  defaultShareTermsValues,
  shareTermsShape,
  toShareTerms,
} from '@/components/share-terms-form'
import { useAskForAccess } from '../api'

type Borrowable = components['schemas']['Borrowable']

const formSchema = z
  .object({
    ...shareTermsShape,
    message: z
      .string()
      .trim()
      .max(500, 'Message must be 500 characters or fewer.'),
  })
  .superRefine(checkSharePeriod)
type AskForm = z.infer<typeof formSchema>

type AskDialogProps = {
  borrowable: Borrowable
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function AskDialog({ borrowable, open, onOpenChange }: AskDialogProps) {
  const returnFocus = useReturnFocus()
  const { provider, owner, via } = borrowable
  // Each row has one via; asking through a group makes the share the group's.
  const group =
    via.type === 'group'
      ? { id: via.id, name: via.display_name ?? 'you asked through' }
      : null
  const ask = useAskForAccess()
  const keyFor = useIdempotencyKey()
  const form = useForm<AskForm>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      ...defaultShareTermsValues(provider.models.map((model) => model.id)),
      message: '',
    },
  })

  const onSubmit = async ({ message, ...terms }: AskForm) => {
    const body = {
      provider_id: provider.id,
      ...(group ? { group_id: group.id } : {}),
      terms: toShareTerms(terms),
      ...(message ? { message } : {}),
    }
    try {
      await ask.mutateAsync({ body, idempotencyKey: keyFor(body) })
      toast.success(`Request sent to ${owner.display_name}.`)
      onOpenChange(false)
    } catch (error) {
      form.setError('root', {
        message: isStatus(error, 404)
          ? `${owner.display_name} no longer shares ${provider.display_name} with you. Close this and refresh.`
          : errorMessage(error),
      })
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus} className='sm:max-w-2xl'>
        <DialogHeader className='text-start'>
          <DialogTitle>
            Ask {owner.display_name} for {provider.display_name}
          </DialogTitle>
          <DialogDescription>
            Propose the terms you need. Access starts only after{' '}
            {owner.display_name} accepts.
            {group &&
              ` If accepted, the share goes to the whole group ${group.name}, not only to you: every member can use ${provider.display_name}.`}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            noValidate
            onSubmit={form.handleSubmit(onSubmit)}
            className='flex flex-col gap-4'
          >
            <ShareTermsFields control={form.control} models={provider.models} />
            <FormField
              control={form.control}
              name='message'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Message (optional)</FormLabel>
                  <FormControl>
                    <Input autoComplete='off' maxLength={500} {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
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
                Send request
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
