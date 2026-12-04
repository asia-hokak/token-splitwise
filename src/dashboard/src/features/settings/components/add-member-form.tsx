import { zodResolver } from '@hookform/resolvers/zod'
import { LoaderCircle, UserPlus } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { isStatus } from '@/lib/api'
import { z } from '@/lib/zod'
import { useFriendOptions } from '@/hooks/use-options'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { NativeSelect } from '@/components/ui/native-select'
import { toastError } from '@/components/paged-section'
import { useAddGroupMember } from '../queries'
import { describeError } from '../utils'

const addMemberSchema = z.object({
  userId: z.string().min(1, 'Choose a friend to add.'),
})
type AddMemberForm = z.infer<typeof addMemberSchema>

export function AddMemberForm({
  groupId,
  memberIds,
}: {
  groupId: string
  memberIds: Set<string>
}) {
  const friends = useFriendOptions()
  const addMember = useAddGroupMember(groupId)
  const form = useForm<AddMemberForm>({
    resolver: zodResolver(addMemberSchema),
    defaultValues: { userId: '' },
  })
  const candidates = (friends.data ?? [])
    .map((friend) => friend.user)
    .filter((user) => !memberIds.has(user.id))

  const onSubmit = async ({ userId }: AddMemberForm) => {
    const name = candidates.find((user) => user.id === userId)?.display_name
    try {
      await addMember.mutateAsync(userId)
      toast.success(`Added ${name ?? 'member'}.`)
      form.reset()
    } catch (error) {
      if (isStatus(error, 409)) {
        form.setError('userId', { message: `${name} is already a member.` })
      } else if (isStatus(error, 404)) {
        form.setError('userId', {
          message: `${name} is no longer your friend, so you can't add them.`,
        })
      } else {
        toastError(error, describeError(error))
      }
    }
  }

  const placeholder = friends.isPending
    ? 'Loading friends…'
    : friends.isError
      ? "Couldn't load friends"
      : candidates.length === 0
        ? 'No friends left to add'
        : 'Choose a friend'

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className='flex flex-col gap-2 sm:flex-row sm:items-start'
      >
        <FormField
          control={form.control}
          name='userId'
          render={({ field }) => (
            <FormItem className='flex-1'>
              <FormLabel className='sr-only'>Friend to add</FormLabel>
              <FormControl>
                <NativeSelect disabled={candidates.length === 0} {...field}>
                  <option value=''>{placeholder}</option>
                  {candidates.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.display_name} (@{user.handle})
                    </option>
                  ))}
                </NativeSelect>
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button
          type='submit'
          disabled={addMember.isPending || candidates.length === 0}
        >
          {addMember.isPending ? (
            <LoaderCircle aria-hidden className='animate-spin' />
          ) : (
            <UserPlus aria-hidden />
          )}
          Add member
        </Button>
      </form>
    </Form>
  )
}
