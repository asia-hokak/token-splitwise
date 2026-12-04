import type { components } from '@token-splitwise/sdk'
import { Button } from '@/components/ui/button'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { ListRow, RowList } from '@/components/list-row'
import { StatusBadge, shareRequestStatuses } from '@/components/share-status'
import { formatLimits, formatPeriod } from '@/components/share-terms'
import { useLend } from './lend-provider'

type Provider = components['schemas']['Provider']
type ShareRequest = components['schemas']['ShareRequest']

function RequestRow({
  request,
  provider,
}: {
  request: ShareRequest
  provider: Provider | undefined
}) {
  const { setDialog } = useLend()
  const requester = request.requester.display_name
  const about = `request from ${requester} for ${provider?.display_name ?? 'your provider'}`
  const pending = request.status === 'pending'

  return (
    <ListRow
      title={requester}
      subject={about}
      meta={dotted([
        `@${request.requester.handle}`,
        request.group && `for group ${request.group.name}`,
        provider ? (
          <span className='text-foreground'>{provider.display_name}</span>
        ) : (
          <span>Name unavailable</span>
        ),
        formatLimits(request.terms),
        formatPeriod(request.terms),
        <DateOnly value={request.created_at} />,
        request.message && `“${request.message}”`,
      ])}
      status={<StatusBadge status={shareRequestStatuses[request.status]} />}
      action={
        pending && (
          <Button
            size='sm'
            aria-label={`Accept ${about}`}
            onClick={() => setDialog({ type: 'request-accept', request })}
          >
            Accept
          </Button>
        )
      }
      menu={
        pending
          ? [
              {
                label: 'Counter',
                onSelect: () => setDialog({ type: 'request-counter', request }),
              },
              {
                label: 'Decline',
                destructive: true,
                onSelect: () => setDialog({ type: 'request-decline', request }),
              },
            ]
          : []
      }
    />
  )
}

type IncomingRequestsListProps = {
  data: ShareRequest[]
  providers: ReadonlyMap<string, Provider>
}

export function IncomingRequestsList({
  data,
  providers,
}: IncomingRequestsListProps) {
  return (
    <RowList label='Requests for your providers'>
      {data.map((request) => (
        <RequestRow
          key={request.id}
          request={request}
          provider={providers.get(request.provider_id)}
        />
      ))}
    </RowList>
  )
}
