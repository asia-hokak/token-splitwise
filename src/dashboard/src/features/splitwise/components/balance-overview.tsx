import { useId } from 'react'
import { negateMoney } from '@token-splitwise/sdk'
import {
  CircleAlert,
  HandCoins,
  type LucideIcon,
  Scale,
  User,
  Users,
  Wallet,
} from 'lucide-react'
import { useFriendOptions } from '@/hooks/use-options'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Money, signOf } from '@/components/money'
import { errorMessage } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { ErrorState } from '@/components/states/error-state'
import { type BalanceEntry, useBalances } from '../queries'
import { useSplitwise } from './splitwise-provider'

function BalanceSection({
  title,
  empty,
  entries,
}: {
  title: string
  empty: string
  entries: BalanceEntry[]
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId}>
      <Card className='h-full gap-2'>
        <CardHeader>
          <CardTitle>
            <h2 id={headingId}>{title}</h2>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {entries.length === 0 ? (
            <p className='text-sm text-muted-foreground'>{empty}</p>
          ) : (
            <ul className='divide-y'>
              {entries.map((entry) => (
                <BalanceRow
                  key={`${entry.counterparty.type}:${entry.counterparty.id}`}
                  entry={entry}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  )
}

function StatCard({
  title,
  icon: Icon,
  children,
}: {
  title: string
  icon: LucideIcon
  children: React.ReactNode
}) {
  return (
    <Card className='gap-2'>
      <CardHeader className='flex flex-row items-center justify-between'>
        <CardTitle className='text-sm font-medium'>{title}</CardTitle>
        <Icon className='size-4 text-muted-foreground' aria-hidden />
      </CardHeader>
      <CardContent className='text-2xl font-bold'>{children}</CardContent>
    </Card>
  )
}

function BalanceRow({ entry }: { entry: BalanceEntry }) {
  const { setDialog } = useSplitwise()
  const friends = useFriendOptions().data
  const { counterparty, net } = entry
  const name = counterparty.display_name ?? counterparty.id
  const sign = signOf(net)
  const Icon = counterparty.type === 'group' ? Users : User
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
    <li className='flex flex-wrap items-center gap-x-3 gap-y-2 py-3'>
      <Icon className='size-4 shrink-0 text-muted-foreground' aria-hidden />
      <div className='min-w-40 flex-1'>
        <p className='font-medium wrap-anywhere'>{name}</p>
        <p className='text-xs text-muted-foreground'>
          {kind} · {summary}
        </p>
      </div>
      <Money value={net} signed />
      {sign === -1 && (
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
      )}
    </li>
  )
}

export function BalanceOverview() {
  const { setDialog } = useSplitwise()
  const balances = useBalances()

  if (balances.isPending) {
    return (
      <div
        role='status'
        aria-busy='true'
        className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'
      >
        <span className='sr-only'>Loading balances…</span>
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} aria-hidden className='h-28 rounded-xl' />
        ))}
      </div>
    )
  }

  if (balances.isError) {
    return (
      <Card>
        <ErrorState
          title="Couldn't load your balances."
          description={errorMessage(balances.error)}
          onRetry={() => void balances.refetch()}
        />
      </Card>
    )
  }

  const summary = balances.data
  return (
    <>
      <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
        <StatCard title='Total balance' icon={Scale}>
          <Money value={summary.total} signed />
        </StatCard>
        <StatCard title='You owe' icon={Wallet}>
          <Money value={summary.you_owe} />
        </StatCard>
        <StatCard title='You are owed' icon={HandCoins}>
          <Money value={summary.you_are_owed} />
        </StatCard>
      </div>

      {summary.unresolved_count > 0 && (
        <p className='flex items-center gap-2 text-sm text-muted-foreground'>
          <CircleAlert className='size-4 shrink-0 text-warning' aria-hidden />
          {summary.unresolved_count === 1
            ? "1 usage event couldn't be priced, so these balances leave it out."
            : `${summary.unresolved_count} usage events couldn't be priced, so these balances leave them out.`}
        </p>
      )}

      {summary.entries.length === 0 ? (
        <Card className='gap-2'>
          <CardHeader>
            <CardTitle>
              <h2>Balances</h2>
            </CardTitle>
          </CardHeader>
          <CardContent>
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
          </CardContent>
        </Card>
      ) : (
        <div className='grid gap-4 lg:grid-cols-2'>
          <BalanceSection
            title='Friends'
            empty='No balances with friends.'
            entries={summary.entries.filter(
              ({ counterparty }) => counterparty.type === 'user'
            )}
          />
          <BalanceSection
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
