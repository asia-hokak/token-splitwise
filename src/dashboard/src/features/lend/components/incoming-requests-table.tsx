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
import { useLend } from './lend-provider'

type Provider = components['schemas']['Provider']
type ShareRequest = components['schemas']['ShareRequest']
type Row = ShareRequest & { providerName: string; nameKnown: boolean }

const helper = createColumnHelper<DataTableFeatures, Row>()

function RequestActions({ request }: { request: Row }) {
  const { setDialog } = useLend()
  if (request.status !== 'pending') return null
  const about = `request from ${request.requester.display_name} for ${request.providerName}`
  return (
    <div className='flex flex-wrap justify-end gap-2'>
      <Button
        size='sm'
        aria-label={`Accept ${about}`}
        onClick={() => setDialog({ type: 'request-accept', request })}
      >
        Accept
      </Button>
      <Button
        size='sm'
        variant='outline'
        aria-label={`Counter ${about}`}
        onClick={() => setDialog({ type: 'request-counter', request })}
      >
        Counter
      </Button>
      <Button
        size='sm'
        variant='outline'
        aria-label={`Decline ${about}`}
        onClick={() => setDialog({ type: 'request-decline', request })}
      >
        Decline
      </Button>
    </div>
  )
}

const columns = helper.columns([
  helper.display({
    id: 'requester',
    header: 'From',
    cell: ({ row }) => (
      <div className='flex w-max max-w-56 flex-col wrap-anywhere whitespace-normal'>
        <span className='font-medium'>
          {row.original.requester.display_name}
        </span>
        <span className='text-xs text-muted-foreground'>
          @{row.original.requester.handle}
        </span>
        {row.original.group && (
          <span className='text-xs text-muted-foreground'>
            for group {row.original.group.name}
          </span>
        )}
      </div>
    ),
  }),
  helper.display({
    id: 'provider',
    header: 'Provider',
    cell: ({ row }) => (
      <span className='block w-max max-w-56 wrap-anywhere whitespace-normal'>
        {row.original.nameKnown ? (
          row.original.providerName
        ) : (
          <span className='text-muted-foreground'>Name unavailable</span>
        )}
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
    id: 'message',
    header: 'Message',
    cell: ({ row }) => (
      <span className='block max-w-56 break-words whitespace-normal'>
        {row.original.message ?? (
          <span className='text-muted-foreground'>—</span>
        )}
      </span>
    ),
  }),
  helper.display({
    id: 'status',
    header: 'Status',
    cell: ({ row }) => (
      <StatusBadge status={shareRequestStatuses[row.original.status]} />
    ),
  }),
  helper.display({
    id: 'received',
    header: 'Received',
    cell: ({ row }) => <DateOnly value={row.original.created_at} />,
  }),
  helper.display({
    id: 'actions',
    header: () => <span className='sr-only'>Actions</span>,
    cell: ({ row }) => <RequestActions request={row.original} />,
  }),
])

type IncomingRequestsTableProps = {
  data: ShareRequest[]
  providers: ReadonlyMap<string, Provider>
}

export function IncomingRequestsTable({
  data,
  providers,
}: IncomingRequestsTableProps) {
  const rows = useMemo(
    () =>
      data.map((request) => {
        const name = providers.get(request.provider_id)?.display_name
        return {
          ...request,
          providerName: name ?? 'your provider',
          nameKnown: name !== undefined,
        }
      }),
    [data, providers]
  )
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data: rows,
    getRowId: (row) => row.id,
  })

  return <DataTable table={table} caption='Requests for your providers' />
}
