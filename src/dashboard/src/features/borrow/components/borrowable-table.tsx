import { createColumnHelper, useTable } from '@tanstack/react-table'
import type { components } from '@token-splitwise/sdk'
import { User, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { Money } from '@/components/money'
import { providerKindLabels } from '@/components/provider-kind'
import { StatusBadge } from '@/components/share-status'
import { formatPeriod } from '@/components/share-terms'
import { accessStatus, canAsk } from '../data/data'
import { useBorrow } from './borrow-provider'
import { GroupMembers } from './group-members'

type Borrowable = components['schemas']['Borrowable']

const MODELS_SHOWN = 3

const helper = createColumnHelper<DataTableFeatures, Borrowable>()

function AskButton({ borrowable }: { borrowable: Borrowable }) {
  const { setDialog } = useBorrow()
  if (!canAsk(borrowable)) return null
  return (
    <Button
      size='sm'
      variant='outline'
      aria-label={`Ask ${borrowable.owner.display_name} for ${borrowable.provider.display_name}`}
      onClick={() => setDialog({ type: 'ask', borrowable })}
    >
      Ask
    </Button>
  )
}

function UseButton({ borrowable }: { borrowable: Borrowable }) {
  const { setDialog } = useBorrow()
  if (!borrowable.usable || !borrowable.share) return null
  return (
    <Button
      size='sm'
      variant='outline'
      aria-label={`Use ${borrowable.provider.display_name}`}
      onClick={() => setDialog({ type: 'use', borrowable })}
    >
      Use
    </Button>
  )
}

const columns = helper.columns([
  helper.display({
    id: 'provider',
    header: 'Provider',
    cell: ({ row }) => (
      <div className='flex w-max max-w-56 flex-col wrap-anywhere whitespace-normal'>
        <span className='font-medium'>
          {row.original.provider.display_name}
        </span>
        <span className='text-xs text-muted-foreground'>
          {providerKindLabels[row.original.provider.kind]}
        </span>
      </div>
    ),
  }),
  helper.display({
    id: 'owner',
    header: 'Owner',
    cell: ({ row }) => (
      <div className='flex w-max max-w-56 flex-col wrap-anywhere whitespace-normal'>
        <span>{row.original.owner.display_name}</span>
        <span className='text-xs text-muted-foreground'>
          @{row.original.owner.handle}
        </span>
      </div>
    ),
  }),
  helper.display({
    id: 'via',
    header: 'Shared through',
    cell: ({ row }) => {
      const { via } = row.original
      const Icon = via.type === 'group' ? Users : User
      const name =
        via.display_name ?? (via.type === 'group' ? 'A group' : 'Friend')
      return (
        <div className='flex flex-col items-start gap-0.5'>
          <span className='inline-flex w-max max-w-56 items-center gap-1.5 wrap-anywhere whitespace-normal'>
            <Icon aria-hidden className='size-4 text-muted-foreground' />
            <span className='sr-only'>
              {via.type === 'group' ? 'Group' : 'Friend'}:
            </span>
            {name}
          </span>
          {via.type === 'group' && (
            <GroupMembers groupId={via.id} name={name} />
          )}
        </div>
      )
    },
  }),
  helper.display({
    id: 'models',
    header: 'Models',
    cell: ({ row }) => {
      const { models } = row.original.provider
      const hidden = models.length - MODELS_SHOWN
      return (
        <span className='block w-max max-w-56 wrap-anywhere whitespace-normal'>
          {models
            .slice(0, MODELS_SHOWN)
            .map((model) => model.display_name ?? model.id)
            .join(', ')}
          {hidden > 0 && (
            <span className='text-muted-foreground'> +{hidden} more</span>
          )}
        </span>
      )
    },
  }),
  helper.display({
    id: 'access',
    header: 'Access',
    cell: ({ row }) => <StatusBadge status={accessStatus(row.original)} />,
  }),
  helper.display({
    id: 'limits',
    header: 'Remaining',
    cell: ({ row }) => {
      const { remaining, share } = row.original
      if (!share) return <span className='text-muted-foreground'>—</span>
      const { request_limit } = share.terms
      return (
        <span className='flex flex-col'>
          {remaining ? (
            <span>
              <Money value={remaining} /> left
            </span>
          ) : (
            <span className='text-muted-foreground'>No USD cap</span>
          )}
          {request_limit !== undefined && (
            <span className='text-xs text-muted-foreground'>
              {share.requests_used.toLocaleString()} of{' '}
              {request_limit.toLocaleString()} requests used
            </span>
          )}
        </span>
      )
    },
  }),
  helper.display({
    id: 'period',
    header: 'Period',
    cell: ({ row }) =>
      row.original.share ? (
        formatPeriod(row.original.share.terms)
      ) : (
        <span className='text-muted-foreground'>—</span>
      ),
  }),
  helper.display({
    id: 'actions',
    header: () => <span className='sr-only'>Actions</span>,
    cell: ({ row }) => (
      <>
        <AskButton borrowable={row.original} />
        <UseButton borrowable={row.original} />
      </>
    ),
  }),
])

export function BorrowableTable({ data }: { data: Borrowable[] }) {
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId: (row) => `${row.provider.id}:${row.via.type}:${row.via.id}`,
  })

  return (
    <DataTable table={table} caption='Providers shared with you' empty={null} />
  )
}
