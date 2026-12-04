import { useMemo } from 'react'
import { createColumnHelper, useTable } from '@tanstack/react-table'
import { CircleCheck, CircleX, Clock } from 'lucide-react'
import { useMe } from '@/hooks/use-me'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { DateTime } from '@/components/date-time'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type Settlement, nameFor, useSettlements } from '../queries'
import { GroupLabel } from './group-label'
import { LedgerEntry, LedgerNote } from './ledger-entry'
import { useSplitwise } from './splitwise-provider'

const statusDisplay = {
  pending: { label: 'Pending', icon: Clock, tone: 'text-warning' },
  confirmed: { label: 'Confirmed', icon: CircleCheck, tone: 'text-success' },
  rejected: { label: 'Rejected', icon: CircleX, tone: 'text-destructive' },
} as const

function StatusBadge({ status }: { status: Settlement['status'] }) {
  const { label, icon: Icon, tone } = statusDisplay[status]
  return (
    <Badge variant='outline'>
      <Icon className={tone} aria-hidden />
      {label}
    </Badge>
  )
}

function Actions({
  settlement,
  meId,
}: {
  settlement: Settlement
  meId: string | undefined
}) {
  const { setDialog } = useSplitwise()
  if (settlement.status !== 'pending' || meId === undefined) return null

  // Only the recipient may decide; the server answers the proposer with 403.
  if (settlement.to.id !== meId) {
    return (
      <span className='inline-block w-max max-w-56 text-xs wrap-anywhere whitespace-normal text-muted-foreground'>
        Waiting for {settlement.to.display_name}
      </span>
    )
  }

  return (
    <div className='flex justify-end gap-2'>
      <Button
        size='sm'
        onClick={() => setDialog({ type: 'confirm', settlement })}
      >
        Confirm
      </Button>
      <Button
        size='sm'
        variant='outline'
        onClick={() => setDialog({ type: 'reject', settlement })}
      >
        Reject
      </Button>
    </div>
  )
}

const helper = createColumnHelper<DataTableFeatures, Settlement>()

function SettlementsLedger({ rows }: { rows: Settlement[] }) {
  const meId = useMe().data?.id
  const columns = useMemo(
    () =>
      helper.columns([
        helper.display({
          id: 'payment',
          header: 'Payment',
          meta: { className: 'w-full' },
          cell: ({ row }) => {
            const { from, to, group_id, note } = row.original
            return (
              <LedgerEntry className='lg:max-w-96'>
                {nameFor(from, meId)} paid{' '}
                {to.id === meId ? 'you' : to.display_name}
                <GroupLabel groupId={group_id} />
                {note && (
                  <LedgerNote>
                    <span
                      title={note}
                      className='inline-block max-w-48 truncate align-bottom'
                    >
                      {note}
                    </span>
                  </LedgerNote>
                )}
              </LedgerEntry>
            )
          },
        }),
        helper.display({
          id: 'amount',
          header: 'Amount',
          meta: { className: 'text-end' },
          cell: ({ row }) => <Money value={row.original.amount} />,
        }),
        helper.display({
          id: 'status',
          header: 'Status',
          cell: ({ row }) => <StatusBadge status={row.original.status} />,
        }),
        helper.display({
          id: 'date',
          header: 'Date',
          cell: ({ row }) => (
            <DateTime
              value={row.original.created_at}
              className='text-muted-foreground'
            />
          ),
        }),
        helper.display({
          id: 'actions',
          header: () => <span className='sr-only'>Actions</span>,
          meta: { className: 'text-end' },
          cell: ({ row }) => <Actions settlement={row.original} meId={meId} />,
        }),
      ]),
    [meId]
  )
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data: rows,
    getRowId: (row) => row.id,
  })
  return <DataTable table={table} caption='Settlements' />
}

export function SettlementsTable() {
  const { setDialog } = useSplitwise()
  const settlements = useSettlements()

  return (
    <PagedSection
      query={settlements}
      loadingLabel='Loading settlements…'
      errorTitle="Couldn't load settlements."
      empty={
        <EmptyState
          title='No settlements yet'
          description='Record a payment you made to a friend. It moves balances once they confirm it.'
          action={
            <Button
              onClick={() => setDialog({ type: 'settle-up', defaults: {} })}
            >
              Settle up
            </Button>
          }
        />
      }
    >
      {(rows) => <SettlementsLedger rows={rows} />}
    </PagedSection>
  )
}
