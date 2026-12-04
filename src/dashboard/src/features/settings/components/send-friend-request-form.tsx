import { zodResolver } from '@hookform/resolvers/zod'
import { LoaderCircle, Send } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { isStatus } from '@/lib/api'
import { z } from '@/lib/zod'
import { useMe } from '@/hooks/use-me'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { toastError } from '@/components/paged-section'
import { useSendFriendRequest } from '../queries'
import { describeError } from '../utils'

const formSchema = z.object({
  handle: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9_]{3,32}$/,
      'Handle is 3 to 32 lowercase letters, digits or underscores.'
    ),
})
type FriendRequestForm = z.infer<typeof formSchema>

export function SendFriendRequestForm() {
  const sendRequest = useSendFriendRequest()
  const myHandle = useMe().data?.handle
  const form = useForm<FriendRequestForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { handle: '' },
  })

  const onSubmit = async ({ handle }: FriendRequestForm) => {
    if (handle === myHandle) {
      form.setError('handle', { message: "That's your own handle." })
      return
    }
    try {
      await sendRequest.mutateAsync(handle)
      toast.success(`Friend request sent to @${handle}.`)
      form.reset()
    } catch (error) {
      if (isStatus(error, 404)) {
        form.setError('handle', {
          message: `No user has the handle @${handle}.`,
        })
      } else if (isStatus(error, 409)) {
        form.setError('handle', {
          message: `You're already friends with @${handle} or a request is pending.`,
        })
      } else {
        toastError(error, describeError(error))
      }
    }
  }

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit)}
        className='flex flex-col gap-2 sm:flex-row sm:items-start'
      >
        <FormField
          control={form.control}
          name='handle'
          render={({ field }) => (
            <FormItem className='flex-1'>
              <FormLabel className='sr-only'>Friend's handle</FormLabel>
              <FormControl>
                <Input
                  placeholder='Their handle, e.g. ana_b'
                  autoComplete='off'
                  autoCapitalize='none'
                  spellCheck={false}
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type='submit' disabled={sendRequest.isPending}>
          {sendRequest.isPending ? (
            <LoaderCircle aria-hidden className='animate-spin' />
          ) : (
            <Send aria-hidden />
          )}
          Send request
        </Button>
      </form>
    </Form>
  )
}
