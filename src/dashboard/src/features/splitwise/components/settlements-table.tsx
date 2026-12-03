import { CircleCheck, CircleX, Clock } from 'lucide-react'
import { useMe } from '@/hooks/use-me'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { DateTime } from '@/components/date-time'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type Settlement, nameFor, useSettlements } from '../queries'
import { GroupLabel } from './group-label'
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

export function SettlementsTable() {
  const { setDialog } = useSplitwise()
  const me = useMe().data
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
      {(rows) => (
        <div className='rounded-md border'>
          <Table>
            <TableCaption className='sr-only'>Settlements</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Payment</TableHead>
                <TableHead className='text-end'>Amount</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className='text-end'>
                  <span className='sr-only'>Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((settlement) => (
                <TableRow key={settlement.id}>
                  <TableCell>
                    <DateTime value={settlement.created_at} />
                  </TableCell>
                  <TableCell>
                    <p className='w-max max-w-56 wrap-anywhere whitespace-normal'>
                      {nameFor(settlement.from, me?.id)} paid{' '}
                      {settlement.to.id === me?.id
                        ? 'you'
                        : settlement.to.display_name}
                    </p>
                    <GroupLabel groupId={settlement.group_id} />
                    {settlement.note && (
                      <p className='max-w-64 truncate text-xs text-muted-foreground'>
                        {settlement.note}
                      </p>
                    )}
                  </TableCell>
                  <TableCell className='text-end'>
                    <Money value={settlement.amount} />
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={settlement.status} />
                  </TableCell>
                  <TableCell className='text-end'>
                    <Actions settlement={settlement} meId={me?.id} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </PagedSection>
  )
}
