import { useMemo } from 'react'
import { createColumnHelper, useTable } from '@tanstack/react-table'
import type { components } from '@token-splitwise/sdk'
import { Button } from '@/components/ui/button'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { DateOnly } from '@/components/date-time'
import { StatusBadge, shareRequestStatuses } from '@/components/share-status'
import { ShareLimits, formatPeriod } from '@/components/share-terms'
import { useBorrow } from './borrow-provider'

type ShareRequest = components['schemas']['ShareRequest']
type Row = ShareRequest & { providerName: string; nameKnown: boolean }

const helper = createColumnHelper<DataTableFeatures, Row>()

function CounterOfferActions({ request }: { request: Row }) {
  const { setDialog } = useBorrow()
  if (request.status !== 'countered' || !request.counter_terms) return null
  const open = (type: 'accept-counter' | 'decline-counter') =>
    setDialog({ type, request, providerName: request.providerName })
  return (
    <div className='flex justify-end gap-2'>
      <Button
        size='sm'
        variant='outline'
        aria-label={`Decline counter-offer for ${request.providerName}`}
        onClick={() => open('decline-counter')}
      >
        Decline
      </Button>
      <Button
        size='sm'
        aria-label={`Review counter-offer for ${request.providerName}`}
        onClick={() => open('accept-counter')}
      >
        Review and accept
      </Button>
    </div>
  )
}

const columns = helper.columns([
  helper.display({
    id: 'provider',
    header: 'Provider',
    cell: ({ row }) => (
      <div className='flex w-max max-w-56 flex-col wrap-anywhere whitespace-normal'>
        {row.original.nameKnown ? (
          <span className='font-medium'>{row.original.providerName}</span>
        ) : (
          <span className='text-muted-foreground'>Name unavailable</span>
        )}
        {row.original.group && (
          <span className='text-xs text-muted-foreground'>
            for group {row.original.group.name}
          </span>
        )}
      </div>
    ),
  }),
  helper.display({
    id: 'owner',
    header: 'Owner',
    cell: ({ row }) => (
      <span className='block w-max max-w-56 wrap-anywhere whitespace-normal'>
        {row.original.owner.display_name}
      </span>
    ),
  }),
  helper.display({
    id: 'terms',
    header: 'Requested limits',
    cell: ({ row }) => <ShareLimits terms={row.original.terms} />,
  }),
  helper.display({
    id: 'period',
    header: 'Period',
    cell: ({ row }) => formatPeriod(row.original.terms),
  }),
  helper.display({
    id: 'status',
    header: 'Status',
    cell: ({ row }) => (
      <StatusBadge status={shareRequestStatuses[row.original.status]} />
    ),
  }),
  helper.display({
    id: 'sent',
    header: 'Sent',
    cell: ({ row }) => <DateOnly value={row.original.created_at} />,
  }),
  helper.display({
    id: 'actions',
    header: () => <span className='sr-only'>Actions</span>,
    cell: ({ row }) => <CounterOfferActions request={row.original} />,
  }),
])

type OutgoingRequestsTableProps = {
  data: ShareRequest[]
  providerNames: ReadonlyMap<string, string>
}

export function OutgoingRequestsTable({
  data,
  providerNames,
}: OutgoingRequestsTableProps) {
  const rows = useMemo(
    () =>
      data.map((request) => {
        const name = providerNames.get(request.provider_id)
        return {
          ...request,
          providerName: name ?? `${request.owner.display_name}'s provider`,
          nameKnown: name !== undefined,
        }
      }),
    [data, providerNames]
  )
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data: rows,
    getRowId: (row) => row.id,
  })

  return <DataTable table={table} caption='Your access requests' />
}
