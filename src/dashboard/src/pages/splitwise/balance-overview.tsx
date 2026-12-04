import { For, type ParentProps, Show, createUniqueId } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { negateMoney } from '@token-splitwise/sdk'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { EmptyState, ErrorState } from '@/components/states'
import { useFriendOptions } from '@/hooks/use-options'
import { errorMessage } from '@/lib/errors'
import { signOf } from '@/lib/format'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { type BalanceEntry, useBalances } from './queries'
import { useSettleUp } from './settle-up-dialog'

function BalanceSection(props: ParentProps<{ title: string }>) {
  const headingId = createUniqueId()
  return (
    <section aria-labelledby={headingId} class='flex min-w-0 flex-col gap-2'>
      <h2 id={headingId} class='text-[13px] font-medium text-v2-text-text-base'>
        {props.title}
      </h2>
      <div class='rounded-md border border-v2-border-border-muted px-3'>
        {props.children}
      </div>
    </section>
  )
}

function BalanceList(props: {
  title: string
  empty: string
  entries: BalanceEntry[]
}) {
  return (
    <BalanceSection title={props.title}>
      <Show
        when={props.entries.length > 0}
        fallback={
          <p class='py-2.5 text-[13px] text-v2-text-text-muted'>
            {props.empty}
          </p>
        }
      >
        <RowList label={`Balances with ${props.title.toLowerCase()}`}>
          <For each={props.entries}>
            {(entry) => <BalanceRow entry={entry} />}
          </For>
        </RowList>
      </Show>
    </BalanceSection>
  )
}

function Figure(props: ParentProps<{ label: string }>) {
  return (
    <div class='flex items-baseline justify-between gap-2 px-3 py-2.5 sm:flex-col sm:items-start sm:gap-1'>
      <dt class='text-[12px] text-v2-text-text-muted'>{props.label}</dt>
      <dd class='text-[15px] font-medium text-v2-text-text-base'>
        {props.children}
      </dd>
    </div>
  )
}

function BalanceRow(props: { entry: BalanceEntry }) {
  const settleUp = useSettleUp()
  const friends = useFriendOptions()
  const name = () =>
    props.entry.counterparty.display_name ?? props.entry.counterparty.id
  const sign = () => signOf(props.entry.net)
  // Plain "Friend" until the list loads, so a row never flickers or guesses.
  const kind = () => {
    const { counterparty } = props.entry
    if (counterparty.type === 'group') return 'Group'
    const list = friends.data
    return list && !list.some(({ user }) => user.id === counterparty.id)
      ? 'Former friend'
      : 'Friend'
  }
  const summary = () => {
    const value = sign()
    if (value === null) return 'Balance unavailable'
    if (value < 0) return 'You owe'
    return value > 0 ? 'Owes you' : 'Settled up'
  }

  return (
    <ListRow
      title={name()}
      meta={`${kind()} · ${summary()}`}
      status={<Money value={props.entry.net} signed />}
      action={
        <Show when={sign() === -1}>
          <Button
            size='small'
            variant='neutral'
            onClick={() => {
              const { counterparty, net } = props.entry
              // A group's net is not owed to any one member, so the payee and
              // amount are left to choose.
              settleUp(
                counterparty.type === 'group'
                  ? { groupId: counterparty.id }
                  : {
                      toUserId: counterparty.id,
                      toUserName: name(),
                      amount: negateMoney(net).amount,
                    }
              )
            }}
          >
            Settle up
            <span class='sr-only'> with {name()}</span>
          </Button>
        </Show>
      }
    />
  )
}

function SkeletonBlock(props: { class: string }) {
  return (
    <div class={`rounded-md bg-v2-background-bg-layer-02 ${props.class}`} />
  )
}

// Shaped like the loaded overview so nothing jumps when it arrives.
function BalanceSkeleton() {
  return (
    <div role='status' class='flex flex-col gap-4'>
      <span class='sr-only'>Loading balances…</span>
      <div aria-hidden='true' class='flex flex-col gap-4'>
        <div class='grid gap-2 sm:grid-cols-3'>
          <SkeletonBlock class='h-10 sm:h-16' />
          <SkeletonBlock class='h-10 sm:h-16' />
          <SkeletonBlock class='h-10 sm:h-16' />
        </div>
        <div class='grid gap-4 lg:grid-cols-2'>
          <SkeletonBlock class='h-24' />
          <SkeletonBlock class='h-24' />
        </div>
      </div>
    </div>
  )
}

export function BalanceOverview() {
  const settleUp = useSettleUp()
  const balances = useBalances()
  const unresolvedNotice = (count: number) =>
    count === 1
      ? "1 usage event couldn't be priced, so these balances leave it out."
      : `${count} usage events couldn't be priced, so these balances leave them out.`

  return (
    <Show
      when={balances.data}
      fallback={
        <Show when={balances.isError} fallback={<BalanceSkeleton />}>
          <ErrorState
            title="Couldn't load your balances."
            description={errorMessage(balances.error)}
            retrying={balances.isFetching}
            onRetry={() => void balances.refetch()}
          />
        </Show>
      }
    >
      {(summary) => (
        <div class='flex min-w-0 flex-col gap-4'>
          <dl class='grid divide-y divide-v2-border-border-muted rounded-md border border-v2-border-border-muted sm:grid-cols-3 sm:divide-x sm:divide-y-0'>
            <Figure label='Total balance'>
              <Money value={summary().total} signed />
            </Figure>
            <Figure label='You owe'>
              <Money value={summary().you_owe} />
            </Figure>
            <Figure label='You are owed'>
              <Money value={summary().you_are_owed} />
            </Figure>
          </dl>

          <Show when={summary().unresolved_count > 0}>
            <p class='flex items-center gap-2 text-[13px] text-v2-text-text-muted'>
              <Icon
                name='warning'
                aria-hidden='true'
                class='shrink-0 text-v2-state-fg-warning'
              />
              {unresolvedNotice(summary().unresolved_count)}
            </p>
          </Show>

          <Show
            when={summary().entries.length > 0}
            fallback={
              <BalanceSection title='Balances'>
                <EmptyState
                  title='You are all settled up'
                  description='Balances with friends and groups appear here once someone uses a shared provider.'
                  action={
                    <Button variant='neutral' onClick={() => settleUp({})}>
                      Record a payment
                    </Button>
                  }
                />
              </BalanceSection>
            }
          >
            <div class='grid gap-4 lg:grid-cols-2'>
              <BalanceList
                title='Friends'
                empty='No balances with friends.'
                entries={entriesOf(summary().entries, 'user')}
              />
              <BalanceList
                title='Groups'
                empty='No balances with groups.'
                entries={entriesOf(summary().entries, 'group')}
              />
            </div>
          </Show>
        </div>
      )}
    </Show>
  )
}

function entriesOf(entries: BalanceEntry[], type: 'user' | 'group') {
  return entries.filter(({ counterparty }) => counterparty.type === type)
}
