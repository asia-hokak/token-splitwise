import { useId } from 'react'
import { negateMoney } from '@token-splitwise/sdk'
import { CircleAlert } from 'lucide-react'
import { useFriendOptions } from '@/hooks/use-options'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ListRow, RowList } from '@/components/list-row'
import { Money, signOf } from '@/components/money'
import { errorMessage } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { ErrorState } from '@/components/states/error-state'
import { type BalanceEntry, useBalances } from '../queries'
import { useSplitwise } from './splitwise-provider'

function BalanceSection({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className='flex flex-col gap-2'>
      <h2 id={headingId} className='text-sm font-medium'>
        {title}
      </h2>
      <div className='rounded-lg border px-3'>{children}</div>
    </section>
  )
}

function BalanceList({
  title,
  empty,
  entries,
}: {
  title: string
  empty: string
  entries: BalanceEntry[]
}) {
  return (
    <BalanceSection title={title}>
      {entries.length === 0 ? (
        <p className='py-2.5 text-sm text-muted-foreground'>{empty}</p>
      ) : (
        <RowList label={`Balances with ${title.toLowerCase()}`}>
          {entries.map((entry) => (
            <BalanceRow
              key={`${entry.counterparty.type}:${entry.counterparty.id}`}
              entry={entry}
            />
          ))}
        </RowList>
      )}
    </BalanceSection>
  )
}

function Figure({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className='flex items-baseline justify-between gap-2 px-3 py-2.5 sm:flex-col sm:items-start sm:gap-1'>
      <dt className='text-xs text-muted-foreground'>{label}</dt>
      <dd className='text-base font-semibold'>{children}</dd>
    </div>
  )
}

function BalanceRow({ entry }: { entry: BalanceEntry }) {
  const { setDialog } = useSplitwise()
  const friends = useFriendOptions().data
  const { counterparty, net } = entry
  const name = counterparty.display_name ?? counterparty.id
  const sign = signOf(net)
  // Plain "Friend" until the list loads, so a row never flickers or guesses.
  const kind =
    counterparty.type === 'group'
      ? 'Group'
      : friends && !friends.some(({ user }) => user.id === counterparty.id)
        ? 'Former friend'
        : 'Friend'
  const summary =
    sign === null
      ? 'Balance unavailable'
      : sign < 0
        ? 'You owe'
        : sign > 0
          ? 'Owes you'
          : 'Settled up'

  return (
    <ListRow
      title={name}
      meta={`${kind} · ${summary}`}
      status={<Money value={net} signed />}
      action={
        sign === -1 && (
          <Button
            variant='outline'
            size='sm'
            onClick={() =>
              setDialog({
                type: 'settle-up',
                // A group's net is not owed to any one member, so the payee and
                // amount are left to choose.
                defaults:
                  counterparty.type === 'group'
                    ? { groupId: counterparty.id }
                    : {
                        toUserId: counterparty.id,
                        toUserName: name,
                        amount: negateMoney(net).amount,
                      },
              })
            }
          >
            Settle up
            <span className='sr-only'> with {name}</span>
          </Button>
        )
      }
    />
  )
}

export function BalanceOverview() {
  const { setDialog } = useSplitwise()
  const balances = useBalances()

  if (balances.isPending) {
    return (
      <div role='status' aria-busy='true' className='flex flex-col gap-4'>
        <span className='sr-only'>Loading balances…</span>
        <Skeleton aria-hidden className='h-16 rounded-lg' />
        <Skeleton aria-hidden className='h-24 rounded-lg' />
      </div>
    )
  }

  if (balances.isError) {
    return (
      <div className='rounded-lg border'>
        <ErrorState
          title="Couldn't load your balances."
          description={errorMessage(balances.error)}
          onRetry={() => void balances.refetch()}
        />
      </div>
    )
  }

  const summary = balances.data
  return (
    <>
      <dl className='grid divide-y rounded-lg border sm:grid-cols-3 sm:divide-x sm:divide-y-0'>
        <Figure label='Total balance'>
          <Money value={summary.total} signed />
        </Figure>
        <Figure label='You owe'>
          <Money value={summary.you_owe} />
        </Figure>
        <Figure label='You are owed'>
          <Money value={summary.you_are_owed} />
        </Figure>
      </dl>

      {summary.unresolved_count > 0 && (
        <p className='flex items-center gap-2 text-sm text-muted-foreground'>
          <CircleAlert className='size-4 shrink-0 text-warning' aria-hidden />
          {summary.unresolved_count === 1
            ? "1 usage event couldn't be priced, so these balances leave it out."
            : `${summary.unresolved_count} usage events couldn't be priced, so these balances leave them out.`}
        </p>
      )}

      {summary.entries.length === 0 ? (
        <BalanceSection title='Balances'>
          <EmptyState
            title='You are all settled up'
            description='Balances with friends and groups appear here once someone uses a shared provider.'
            action={
              <Button
                variant='outline'
                onClick={() => setDialog({ type: 'settle-up', defaults: {} })}
              >
                Record a payment
              </Button>
            }
          />
        </BalanceSection>
      ) : (
        <div className='grid gap-4 lg:grid-cols-2'>
          <BalanceList
            title='Friends'
            empty='No balances with friends.'
            entries={summary.entries.filter(
              ({ counterparty }) => counterparty.type === 'user'
            )}
          />
          <BalanceList
            title='Groups'
            empty='No balances with groups.'
            entries={summary.entries.filter(
              ({ counterparty }) => counterparty.type === 'group'
            )}
          />
        </div>
      )}
    </>
  )
}
