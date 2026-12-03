import { zodResolver } from '@hookform/resolvers/zod'
import { ApiError, parsePositiveAmount } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm } from 'react-hook-form'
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
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { errorMessage } from '@/components/paged-section'
import { type SettlementCreate, useCreateSettlement } from '../queries'
import type { SettleUpDefaults } from './splitwise-provider'

function isRequestAmount(text: string) {
  try {
    parsePositiveAmount(text)
    return true
  } catch {
    return false
  }
}

function amountProblem(text: string): string | null {
  if (text === '') return 'Amount is required.'
  if (isRequestAmount(text)) return null
  if (/^-|^0+(\.0+)?$/.test(text)) return 'Amount must be greater than zero.'
  return 'Enter an amount in US dollars, such as 12.50, with at most 9 digits on each side of the point.'
}

const formSchema = z.object({
  toUserId: z.string().min(1, 'Choose who you paid.'),
  groupId: z.string(),
  amount: z
    .string()
    .trim()
    .superRefine((value, ctx) => {
      const problem = amountProblem(value)
      if (problem) ctx.addIssue({ code: 'custom', message: problem })
    }),
  note: z.string().trim().max(200, 'Note must be 200 characters or fewer.'),
})
type SettleUpForm = z.infer<typeof formSchema>

const formFieldFor = new Map<string, keyof SettleUpForm>([
  ['to_user_id', 'toUserId'],
  ['group_id', 'groupId'],
  ['amount', 'amount'],
  ['note', 'note'],
])

type SettleUpDialogProps = {
  defaults: SettleUpDefaults
  onClose: () => void
}

export function SettleUpDialog({ defaults, onClose }: SettleUpDialogProps) {
  const returnFocus = useReturnFocus()
  const friends = useFriendOptions()
  const groups = useGroupOptions()
  const createSettlement = useCreateSettlement()
  const idempotencyKey = useIdempotencyKey()
  const form = useForm<SettleUpForm>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      toUserId: defaults.toUserId ?? '',
      groupId: '',
      amount: defaults.amount ?? '',
      note: '',
    },
  })

  const friendList = friends.data ?? []
  const pending = createSettlement.isPending

  const onSubmit = async (values: SettleUpForm) => {
    const body: SettlementCreate = {
      to_user_id: values.toUserId,
      amount: { amount: values.amount, currency: 'USD' },
      ...(values.groupId ? { group_id: values.groupId } : {}),
      ...(values.note ? { note: values.note } : {}),
    }
    try {
      const settlement = await createSettlement.mutateAsync({
        body,
        idempotencyKey: idempotencyKey(body),
      })
      onClose()
      toast.success(
        `Payment to ${settlement.to.display_name} recorded. It counts once they confirm it.`
      )
    } catch (error) {
      const fields = error instanceof ApiError ? error.fields : {}
      let placed = false
      for (const [key, message] of Object.entries(fields)) {
        const name = formFieldFor.get(key)
        if (!name) continue
        form.setError(name, { message })
        placed = true
      }
      if (!placed) {
        form.setError('root', {
          message: errorMessage(error),
        })
      }
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent {...returnFocus}>
        <DialogHeader className='text-start'>
          <DialogTitle>Settle up</DialogTitle>
          <DialogDescription>
            Record a payment you made outside Token Splitwise. It moves balances
            only after the recipient confirms it.
          </DialogDescription>
        </DialogHeader>
        <Form {...form}>
          <form
            id='settle-up-form'
            noValidate
            onSubmit={form.handleSubmit(onSubmit)}
            className='flex flex-col gap-4'
          >
            <FormField
              control={form.control}
              name='toUserId'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Paid to</FormLabel>
                  <FormControl>
                    <NativeSelect
                      {...field}
                      disabled={friends.isPending || friendList.length === 0}
                    >
                      <option value=''>
                        {friends.isPending
                          ? 'Loading friends…'
                          : 'Choose a friend'}
                      </option>
                      {friendList.map(({ user }) => (
                        <option key={user.id} value={user.id}>
                          {user.display_name} (@{user.handle})
                        </option>
                      ))}
                    </NativeSelect>
                  </FormControl>
                  {friends.isError ? (
                    <FormDescription className='flex flex-wrap items-center gap-2'>
                      Couldn&apos;t load your friends.
                      <Button
                        type='button'
                        variant='link'
                        className='h-auto p-0 text-foreground underline'
                        onClick={() => void friends.refetch()}
                      >
                        Try again
                      </Button>
                    </FormDescription>
                  ) : (
                    friends.isSuccess &&
                    friendList.length === 0 && (
                      <FormDescription>
                        Add a friend before recording a payment.
                      </FormDescription>
                    )
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='groupId'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Group (optional)</FormLabel>
                  <FormControl>
                    <NativeSelect {...field}>
                      <option value=''>No group</option>
                      {(groups.data ?? []).map((group) => (
                        <option key={group.id} value={group.id}>
                          {group.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </FormControl>
                  {groups.isError && (
                    <FormDescription className='text-destructive'>
                      Couldn&apos;t load your groups.
                    </FormDescription>
                  )}
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='amount'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Amount (USD)</FormLabel>
                  <FormControl>
                    <Input
                      inputMode='decimal'
                      autoComplete='off'
                      placeholder='12.50'
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name='note'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Note (optional)</FormLabel>
                  <FormControl>
                    <Input autoComplete='off' maxLength={200} {...field} />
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
          </form>
        </Form>
        <DialogFooter>
          <Button
            type='button'
            variant='outline'
            disabled={pending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type='submit'
            form='settle-up-form'
            disabled={pending}
            aria-busy={pending}
          >
            {pending && <LoaderCircle className='animate-spin' aria-hidden />}
            Record payment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
