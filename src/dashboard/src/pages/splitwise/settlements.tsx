import { Match, Show, Switch } from 'solid-js'
import { confirm } from '@/components/confirm'
import { DateTime } from '@/components/date-time'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { StatusBadge, type StatusDisplay } from '@/components/share-status'
import { EmptyState } from '@/components/states'
import { useMe } from '@/hooks/use-me'
import { formatExactUsd, isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import {
  GroupLabel,
  type LedgerColumn,
  LedgerEntry,
  LedgerNote,
  LedgerTable,
} from './ledger-table'
import {
  type Settlement,
  type SettlementDecision,
  nameFor,
  useRespondSettlement,
  useSettlements,
} from './queries'
import { useSettleUp } from './settle-up-dialog'

const settlementStatuses: Record<Settlement['status'], StatusDisplay> = {
  pending: { label: 'Pending', icon: 'clock', tone: 'warning' },
  confirmed: { label: 'Confirmed', icon: 'circle-check', tone: 'success' },
  rejected: { label: 'Rejected', icon: 'circle-x', tone: 'danger' },
}

function useDecide() {
  const dialog = useDialog()
  const respond = useRespondSettlement()
  return (settlement: Settlement, decision: SettlementDecision) => {
    const from = settlement.from.display_name
    const amount =
      formatExactUsd(settlement.amount.amount) ?? 'an unreadable amount'
    const confirming = decision === 'confirm'
    void confirm(dialog, {
      title: confirming ? 'Confirm payment' : 'Reject payment',
      description: confirming ? (
        <>
          Confirm that <bdi>{from}</bdi> paid you {amount}? Your balance with{' '}
          <bdi>{from}</bdi> moves by {amount}.
        </>
      ) : (
        <>
          Reject <bdi>{from}</bdi>'s {amount} payment? Balances stay as they
          are.
        </>
      ),
      confirmLabel: confirming ? 'Confirm payment' : 'Reject payment',
      danger: !confirming,
      onConfirm: async () => {
        await respond.mutateAsync({ settlementId: settlement.id, decision })
        notify({
          variant: 'success',
          title: confirming
            ? `Confirmed ${isolate(from)}'s ${amount} payment.`
            : `Rejected ${isolate(from)}'s ${amount} payment.`,
        })
      },
    })
  }
}

// Only the recipient may decide; the server answers the proposer with 403.
function Actions(props: { settlement: Settlement; meId: string | undefined }) {
  const decide = useDecide()
  return (
    <Show when={props.settlement.status === 'pending' && props.meId}>
      <Switch>
        <Match when={props.settlement.to.id === props.meId}>
          <div class='flex justify-end gap-2'>
            <Button
              size='small'
              variant='contrast'
              onClick={() => decide(props.settlement, 'confirm')}
            >
              Confirm
            </Button>
            <Button
              size='small'
              variant='neutral'
              onClick={() => decide(props.settlement, 'reject')}
            >
              Reject
            </Button>
          </div>
        </Match>
        <Match when={true}>
          <span class='inline-block w-max max-w-56 text-[12px] wrap-anywhere whitespace-normal text-v2-text-text-muted'>
            Waiting for <bdi>{props.settlement.to.display_name}</bdi>
          </span>
        </Match>
      </Switch>
    </Show>
  )
}

function SettlementsLedger(props: { rows: Settlement[] }) {
  const me = useMe()
  const meId = () => me.data?.id
  const columns: LedgerColumn<Settlement>[] = [
    {
      header: 'Payment',
      grow: true,
      cell: (row) => (
        <LedgerEntry class='lg:max-w-96'>
          <bdi>{nameFor(row.from, meId())}</bdi> paid{' '}
          {row.to.id === meId() ? 'you' : <bdi>{row.to.display_name}</bdi>}
          <GroupLabel groupId={row.group_id} />
          <Show when={row.note}>
            {(note) => (
              <LedgerNote>
                <span
                  title={note()}
                  class='inline-block max-w-48 truncate align-bottom leading-4'
                >
                  {note()}
                </span>
              </LedgerNote>
            )}
          </Show>
        </LedgerEntry>
      ),
    },
    {
      header: 'Amount',
      end: true,
      cell: (row) => <Money value={row.amount} />,
    },
    {
      header: 'Status',
      cell: (row) => <StatusBadge display={settlementStatuses[row.status]} />,
    },
    {
      header: 'Date',
      cell: (row) => (
        <DateTime value={row.created_at} class='text-v2-text-text-muted' />
      ),
    },
    {
      header: <span class='sr-only'>Actions</span>,
      end: true,
      cell: (row) => <Actions settlement={row} meId={meId()} />,
    },
  ]
  return (
    <LedgerTable caption='Settlements' columns={columns} rows={props.rows} />
  )
}

export function Settlements() {
  const settleUp = useSettleUp()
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
            <Button variant='contrast' onClick={() => settleUp({})}>
              Settle up
            </Button>
          }
        />
      }
    >
      {(rows) => <SettlementsLedger rows={rows()} />}
    </PagedSection>
  )
}
