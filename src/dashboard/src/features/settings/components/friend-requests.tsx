import { Suspense, lazy } from 'react'
import { Inbox } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { DateOnly } from '@/components/date-time'
import { PagedSection, toastError } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import {
  type FriendRequest,
  useFriendRequests,
  useRespondFriendRequest,
} from '../queries'
import { describeError } from '../utils'

const SendFriendRequestForm = lazy(() =>
  import('./send-friend-request-form').then((m) => ({
    default: m.SendFriendRequestForm,
  }))
)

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
      toastError(error, describeError(error))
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
                <div className='min-w-40 flex-1 wrap-anywhere'>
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
        <Suspense fallback={<Skeleton className='h-9' />}>
          <SendFriendRequestForm />
        </Suspense>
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
