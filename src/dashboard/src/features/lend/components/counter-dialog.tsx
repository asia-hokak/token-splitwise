import { zodResolver } from '@hookform/resolvers/zod'
import type { components } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from '@/lib/zod'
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
import { Form } from '@/components/ui/form'
import { errorMessage } from '@/components/paged-section'
import {
  ShareTermsFields,
  type ShareTermsValues,
  checkSharePeriod,
  shareTermsShape,
  shareTermsValues,
  toShareTerms,
} from '@/components/share-terms-form'
import { useCounterRequest } from '../api'

type ShareRequest = components['schemas']['ShareRequest']
type Model = components['schemas']['Model']

const formSchema = z.object(shareTermsShape).superRefine(checkSharePeriod)

type CounterDialogProps = {
  request: ShareRequest
  providerName: string
  models: readonly Model[]
  onOpenChange: (open: boolean) => void
}

export function CounterDialog({
  request,
  providerName,
  models,
  onOpenChange,
}: CounterDialogProps) {
  const returnFocus = useReturnFocus()
  const counter = useCounterRequest()
  const form = useForm<ShareTermsValues>({
    resolver: zodResolver(formSchema),
    defaultValues: shareTermsValues(request.terms),
  })
  const requester = request.requester.display_name

  const onSubmit = async (values: ShareTermsValues) => {
    try {
      await counter.mutateAsync({
        requestId: request.id,
        terms: toShareTerms(values),
      })
      toast.success(`Counter-offer sent to ${requester}.`)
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
            Counter {requester}&apos;s request for {providerName}
          </DialogTitle>
          <DialogDescription>
            Propose different terms. Access starts only after {requester}{' '}
            accepts them.
            {request.group &&
              ` The share then goes to the whole group ${request.group.name}, and every member can use it.`}
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            noValidate
            onSubmit={form.handleSubmit(onSubmit)}
            className='flex flex-col gap-4'
          >
            <ShareTermsFields control={form.control} models={models} />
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
                Send counter-offer
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}
