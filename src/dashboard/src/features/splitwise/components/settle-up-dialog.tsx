import { useEffect, useRef } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import {
  ApiError,
  type components,
  parsePositiveAmount,
} from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { useForm, useWatch } from 'react-hook-form'
import { toast } from 'sonner'
import { isStatus } from '@/lib/api'
import { z } from '@/lib/zod'
import { useIdempotencyKey } from '@/hooks/use-idempotency-key'
import { useMe } from '@/hooks/use-me'
import {
  useFriendOptions,
  useGroupMemberOptions,
  useGroupOptions,
} from '@/hooks/use-options'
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

type UserRef = components['schemas']['UserRef']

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
  const me = useMe().data
  const friends = useFriendOptions()
  const groups = useGroupOptions()
  const createSettlement = useCreateSettlement()
  const idempotencyKey = useIdempotencyKey()
  const form = useForm<SettleUpForm>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      toUserId: defaults.toUserId ?? '',
      groupId: defaults.groupId ?? '',
      amount: defaults.amount ?? '',
      note: '',
    },
  })

  // With a group chosen you may pay any other member of it; without one,
  // a friend.
  const groupId = useWatch({ control: form.control, name: 'groupId' })
  const members = useGroupMemberOptions(groupId)
  const scope = groupId ? members : friends
  const scopeList: { user: UserRef }[] | undefined = scope.data
  const people = scopeList
    ?.map(({ user }) => user)
    .filter(({ id }) => id !== me?.id)
  // An ex-friend you still owe is in neither list but may still be paid.
  const isPreset = ({ user }: { user: UserRef }) =>
    user.id === defaults.toUserId
  const preset =
    defaults.toUserId &&
    !scopeList?.some(isPreset) &&
    !friends.data?.some(isPreset)
      ? { id: defaults.toUserId, name: defaults.toUserName ?? 'this person' }
      : null

  // Once the new group's members are known, drop a payee outside it. The
  // preset ex-friend stays payable when no group is chosen.
  const checkedGroup = useRef(groupId)
  useEffect(() => {
    if (!people || checkedGroup.current === groupId) return
    checkedGroup.current = groupId
    const payee = form.getValues('toUserId')
    const stays =
      payee === '' ||
      people.some(({ id }) => id === payee) ||
      (!groupId && payee === defaults.toUserId)
    if (!stays) form.setValue('toUserId', '')
  }, [defaults.toUserId, form, groupId, people])

  const payeeName = (id: string) =>
    people?.find((user) => user.id === id)?.display_name ??
    (id === preset?.id ? preset.name : 'this person')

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
          message: isStatus(error, 404)
            ? `You can't pay ${payeeName(values.toUserId)} in this scope. Choose another group${values.groupId ? ', or No group' : ''}.`
            : errorMessage(error),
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
              name='toUserId'
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Paid to</FormLabel>
                  {/* Even with no one to pay it stays enabled, so its
                      description is read and a submit error can focus it. */}
                  <FormControl>
                    <NativeSelect {...field} disabled={scope.isPending}>
                      <option value=''>
                        {scope.isPending
                          ? groupId
                            ? 'Loading members…'
                            : 'Loading friends…'
                          : groupId
                            ? 'Choose a member'
                            : 'Choose a friend'}
                      </option>
                      {people?.map((user) => (
                        <option key={user.id} value={user.id}>
                          {user.display_name} (@{user.handle})
                        </option>
                      ))}
                      {preset && (
                        <option value={preset.id}>{preset.name}</option>
                      )}
                    </NativeSelect>
                  </FormControl>
                  {scope.isError ? (
                    <FormDescription className='flex flex-wrap items-center gap-2'>
                      {groupId
                        ? "Couldn't load the group's members."
                        : "Couldn't load your friends."}
                      <Button
                        type='button'
                        variant='link'
                        className='h-auto p-0 text-foreground underline'
                        onClick={() => void scope.refetch()}
                      >
                        Try again
                      </Button>
                    </FormDescription>
                  ) : (
                    people?.length === 0 &&
                    !preset && (
                      <FormDescription>
                        {groupId
                          ? 'No one else is in this group.'
                          : 'Add a friend before recording a payment.'}
                      </FormDescription>
                    )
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
