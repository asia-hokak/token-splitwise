import { useId } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Money, signOf } from '@/components/money'
import { PagedSection, errorMessage } from '@/components/paged-section'
import { StatusBadge } from '@/components/share-status'
import { ErrorState } from '@/components/states/error-state'
import { useBorrowable } from '@/features/borrow/api'
import { accessStatus } from '@/features/borrow/data/data'
import { useBalances } from '@/features/splitwise/queries'

function Section({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId}>
      <Card className='h-full'>
        <CardHeader>
          <CardTitle>
            <h3 id={headingId}>{title}</h3>
          </CardTitle>
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </section>
  )
}

function GroupBalance({ groupId }: { groupId: string }) {
  const balances = useBalances()
  if (balances.isPending) return <Skeleton className='h-8 w-32' />
  if (balances.isError) {
    return (
      <ErrorState
        title="Couldn't load the balance."
        description={errorMessage(balances.error)}
        onRetry={() => void balances.refetch()}
      />
    )
  }
  const entry = balances.data.entries.find(
    ({ counterparty }) =>
      counterparty.type === 'group' && counterparty.id === groupId
  )
  if (!entry) {
    return (
      <p className='text-sm text-muted-foreground'>
        No expenses in this group yet.
      </p>
    )
  }
  const sign = signOf(entry.net)
  return (
    <div className='flex flex-col gap-1'>
      <Money value={entry.net} signed className='text-2xl font-bold' />
      <p className='text-sm text-muted-foreground'>
        {sign === null
          ? 'Balance unavailable'
          : sign < 0
            ? 'You owe the group'
            : sign > 0
              ? 'The group owes you'
              : 'Settled up'}
      </p>
    </div>
  )
}

function GroupProviders({ groupId }: { groupId: string }) {
  const borrowable = useBorrowable(groupId)
  return (
    <PagedSection
      query={borrowable}
      loadingLabel='Loading shared providers…'
      errorTitle="Couldn't load shared providers."
      empty={
        <p className='text-sm text-muted-foreground'>
          Nothing is shared in this group yet.
        </p>
      }
    >
      {(items) => (
        <ul className='flex flex-col divide-y'>
          {items.map((item) => (
            <li
              key={`${item.provider.id}:${item.owner.id}`}
              className='flex flex-wrap items-center gap-x-3 gap-y-1 py-2'
            >
              <div className='min-w-40 flex-1'>
                <p className='font-medium wrap-anywhere'>
                  {item.provider.display_name}
                </p>
                <p className='text-xs wrap-anywhere text-muted-foreground'>
                  {`${item.owner.display_name} (@${item.owner.handle})`}
                </p>
              </div>
              <StatusBadge status={accessStatus(item)} />
            </li>
          ))}
        </ul>
      )}
    </PagedSection>
  )
}

export function GroupSummary({ groupId }: { groupId: string }) {
  return (
    <div className='grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]'>
      <Section title='Group balance'>
        <GroupBalance groupId={groupId} />
      </Section>
      <Section title='Providers shared in this group'>
        <GroupProviders groupId={groupId} />
      </Section>
    </div>
  )
}
