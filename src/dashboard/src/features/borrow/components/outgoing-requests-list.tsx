import type { components } from '@token-splitwise/sdk'
import { Button } from '@/components/ui/button'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { StatusBadge, shareRequestStatuses } from '@/components/share-status'
import { formatPeriod } from '@/components/share-terms'
import { useBorrow } from './borrow-provider'

type ShareRequest = components['schemas']['ShareRequest']
type ShareTerms = components['schemas']['ShareTerms']

function requestedLimits({ usd_limit, request_limit }: ShareTerms) {
  if (!usd_limit && request_limit === undefined) return 'No cap'
  return (
    <>
      Limit {usd_limit && <Money value={usd_limit} />}
      {usd_limit && request_limit !== undefined && ', '}
      {request_limit !== undefined &&
        `${request_limit.toLocaleString()} requests`}
    </>
  )
}

function RequestRow({
  request,
  providerName,
}: {
  request: ShareRequest
  providerName: string | undefined
}) {
  const { setDialog } = useBorrow()
  const name = providerName ?? `${request.owner.display_name}'s provider`
  const countered =
    request.status === 'countered' && request.counter_terms !== undefined
  const open = (type: 'accept-counter' | 'decline-counter') =>
    setDialog({ type, request, providerName: name })

  return (
    <ListRow
      title={name}
      meta={dotted([
        providerName === undefined && 'Name unavailable',
        <>
          Asked {request.owner.display_name} on{' '}
          <DateOnly value={request.created_at} />
        </>,
        request.group && `for group ${request.group.name}`,
        requestedLimits(request.terms),
        formatPeriod(request.terms),
      ])}
      status={<StatusBadge status={shareRequestStatuses[request.status]} />}
      action={
        countered && (
          <Button
            size='sm'
            aria-label={`Review counter-offer for ${name}`}
            onClick={() => open('accept-counter')}
          >
            Review counter-offer
          </Button>
        )
      }
      menu={
        countered
          ? [
              {
                label: 'Decline counter-offer',
                destructive: true,
                onSelect: () => open('decline-counter'),
              },
            ]
          : []
      }
    />
  )
}

type OutgoingRequestsListProps = {
  data: ShareRequest[]
  providerNames: ReadonlyMap<string, string>
}

export function OutgoingRequestsList({
  data,
  providerNames,
}: OutgoingRequestsListProps) {
  return (
    <RowList label='Your access requests'>
      {data.map((request) => (
        <RequestRow
          key={request.id}
          request={request}
          providerName={providerNames.get(request.provider_id)}
        />
      ))}
    </RowList>
  )
}
