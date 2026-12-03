import { zodResolver } from '@hookform/resolvers/zod'
import { Inbox, LoaderCircle, Send } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from '@/lib/zod'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { DateOnly } from '@/components/date-time'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import {
  type FriendRequest,
  useFriendRequests,
  useRespondFriendRequest,
  useSendFriendRequest,
} from '../queries'
import { describeError, isStatus } from '../utils'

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

function SendFriendRequestForm() {
  const sendRequest = useSendFriendRequest()
  const form = useForm<FriendRequestForm>({
    resolver: zodResolver(formSchema),
    defaultValues: { handle: '' },
  })

  const onSubmit = async ({ handle }: FriendRequestForm) => {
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
        toast.error(describeError(error))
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

function IncomingRequestActions({ request }: { request: FriendRequest }) {
  const respond = useRespondFriendRequest()
  const name = request.from.display_name

  const decide = async (decision: 'accept' | 'decline') => {
    try {
      await respond.mutateAsync({ requestId: request.id, decision })
      toast.success(
        decision === 'accept'
          ? `You and ${name} are now friends.`
          : `Declined ${name}'s request.`
      )
    } catch (error) {
      toast.error(describeError(error))
    }
  }

  return (
    <div className='flex gap-2'>
      <Button
        size='sm'
        disabled={respond.isPending}
        aria-label={`Accept ${name}'s request`}
        onClick={() => void decide('accept')}
      >
        Accept
      </Button>
      <Button
        size='sm'
        variant='outline'
        disabled={respond.isPending}
        aria-label={`Decline ${name}'s request`}
        onClick={() => void decide('decline')}
      >
        Decline
      </Button>
    </div>
  )
}

function RequestList({ direction }: { direction: 'incoming' | 'outgoing' }) {
  const requests = useFriendRequests(direction)
  const incoming = direction === 'incoming'

  return (
    <PagedSection
      query={requests}
      loadingLabel={`Loading ${direction} requests…`}
      errorTitle={`Couldn't load ${direction} requests.`}
      empty={
        <EmptyState
          icon={Inbox}
          title={incoming ? 'No incoming requests' : 'No sent requests'}
          description={
            incoming
              ? 'Requests from other people appear here.'
              : 'Requests you send stay here until they answer.'
          }
          className='py-6'
        />
      }
    >
      {(items) => (
        <ul className='divide-y'>
          {items.map((request) => {
            const other = incoming ? request.from : request.to
            return (
              <li
                key={request.id}
                className='flex flex-wrap items-center justify-between gap-2 py-3'
              >
                <div>
                  <p className='font-medium'>{other.display_name}</p>
                  <p className='text-sm text-muted-foreground'>
                    @{other.handle} · <DateOnly value={request.created_at} />
                  </p>
                </div>
                {incoming ? (
                  <IncomingRequestActions request={request} />
                ) : (
                  <span className='text-sm text-muted-foreground'>
                    Waiting for a reply
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </PagedSection>
  )
}

export function FriendRequests() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Friend requests</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className='flex flex-col gap-6'>
        <SendFriendRequestForm />
        <section aria-labelledby='incoming-requests' className='grid gap-2'>
          <h3 id='incoming-requests' className='text-sm font-medium'>
            Incoming
          </h3>
          <RequestList direction='incoming' />
        </section>
        <section aria-labelledby='outgoing-requests' className='grid gap-2'>
          <h3 id='outgoing-requests' className='text-sm font-medium'>
            Sent
          </h3>
          <RequestList direction='outgoing' />
        </section>
      </CardContent>
    </Card>
  )
}
