import { For, Show, createSignal, createUniqueId } from 'solid-js'
import { DateTime } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { StatusBadge } from '@/components/share-status'
import { EmptyState } from '@/components/states'
import { useMe } from '@/hooks/use-me'
import { formatCompactCount, formatCount, isolate } from '@/lib/format'
import { Popover } from '@/vendor/opencode-ui/src/components/popover'
import { FilterSelect } from './filter-select'
import {
  GroupLabel,
  type LedgerColumn,
  LedgerEntry,
  LedgerNote,
  LedgerTable,
} from './ledger-table'
import { type UsageEvent, type UsageRole, nameFor, useUsage } from './queries'

const shortLabels: Record<string, string> = { Input: 'In', Output: 'Out' }

// Exact counts would push the ledger past a desktop width; they stay in the
// button's description and its popover.
function Tokens(props: { tokens: UsageEvent['tokens']; label: string }) {
  const exactId = createUniqueId()
  return (
    <Show
      when={props.tokens}
      fallback={
        <span class='text-[12px] text-v2-text-text-muted'>Not reported</span>
      }
    >
      {(tokens) => {
        const always = (): [string, number][] => [
          ['Input', tokens().input],
          ['Output', tokens().output],
        ]
        const billedOnly = (): [string, number][] => [
          ['Cache read', tokens().cache_read],
          ['Cache write', tokens().cache_write],
          ['Reasoning', tokens().reasoning],
          ...Object.entries(tokens().other ?? {}),
        ]
        const all = () => [...always(), ...billedOnly()]
        const shown = () => [
          ...always(),
          ...billedOnly().filter(([, count]) => count > 0),
        ]
        return (
          <Popover
            title='Token details'
            placement='bottom-start'
            triggerAs='button'
            triggerProps={{
              type: 'button',
              'aria-label': `Token details for ${props.label}`,
              'aria-describedby': exactId,
              class:
                '-mx-1 flex w-max max-w-56 cursor-pointer flex-wrap justify-start gap-x-2 rounded-sm px-1 text-[12px] leading-4 hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline-2 focus-visible:outline-v2-border-border-focus',
            }}
            trigger={
              <>
                <For each={shown()}>
                  {([name, count]) => (
                    <span class='flex gap-1'>
                      <span class='text-v2-text-text-muted'>
                        {shortLabels[name] ?? name}
                      </span>
                      <span class='tabular-nums'>
                        {formatCompactCount(count)}
                      </span>
                    </span>
                  )}
                </For>
                <span id={exactId} class='sr-only'>
                  {shown()
                    .map(([name, count]) => `${name} ${formatCount(count)}`)
                    .join('; ')}
                </span>
              </>
            }
          >
            <dl class='grid w-52 max-w-[calc(100vw-4rem)] grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-[13px]'>
              <For each={all()}>
                {([name, count]) => (
                  <>
                    <dt class='wrap-anywhere text-v2-text-text-muted'>
                      {name}
                    </dt>
                    <dd class='text-end tabular-nums'>{formatCount(count)}</dd>
                  </>
                )}
              </For>
            </dl>
          </Popover>
        )
      }}
    </Show>
  )
}

const isPriced = (usage: UsageEvent) =>
  usage.resolution === 'resolved' && !!usage.cost

function Cost(props: { usage: UsageEvent }) {
  return (
    <Show
      when={isPriced(props.usage) && props.usage.cost}
      fallback={
        <StatusBadge
          display={{ label: 'Unresolved', icon: 'warning', tone: 'warning' }}
        />
      }
    >
      {(cost) => <Money value={cost()} />}
    </Show>
  )
}

const unresolvedReasons: Partial<Record<UsageEvent['resolution'], string>> = {
  unresolved_pricing: 'No official price',
  unresolved_usage: 'Usage not reported',
}

function Pricing(props: { usage: UsageEvent }) {
  const notes = () => {
    const { usage } = props
    return [
      !isPriced(usage) &&
        (unresolvedReasons[usage.resolution] ?? 'Cost not available'),
      usage.pricing?.source,
      usage.pricing && `Version ${usage.pricing.version}`,
      isPriced(usage) &&
        usage.subscription_equivalent &&
        'API-equivalent value',
    ].filter((note): note is string => !!note)
  }
  return (
    <Show
      when={notes().length > 0}
      fallback={<span class='text-v2-text-text-muted'>—</span>}
    >
      <div class='w-max max-w-40 text-[12px] leading-4 wrap-anywhere whitespace-normal text-v2-text-text-muted'>
        {dotted(notes())}
      </div>
    </Show>
  )
}

function describe(usage: UsageEvent, meId: string | undefined) {
  if (usage.own_resource) return 'Your own provider · no debt'
  if (usage.lender.id === meId) {
    return `${isolate(usage.borrower.display_name)} used your provider`
  }
  return `${isolate(nameFor(usage.borrower, meId))} used ${isolate(usage.lender.display_name)}’s provider`
}

function UsageLedger(props: { rows: UsageEvent[] }) {
  const me = useMe()
  const meId = () => me.data?.id
  const columns: LedgerColumn<UsageEvent>[] = [
    {
      header: 'Request',
      grow: true,
      cell: (usage) => (
        <LedgerEntry>
          <bdi class='font-medium'>{usage.model}</bdi>
          <LedgerNote>{describe(usage, meId())}</LedgerNote>
          <GroupLabel groupId={usage.group_id} />
          <Show when={usage.outcome && usage.outcome !== 'completed'}>
            <LedgerNote>
              {usage.outcome === 'cancelled' ? 'Cancelled' : 'Upstream error'}
            </LedgerNote>
          </Show>
        </LedgerEntry>
      ),
    },
    { header: 'Cost', end: true, cell: (usage) => <Cost usage={usage} /> },
    {
      header: 'Tokens',
      cell: (usage) => (
        <Tokens
          tokens={usage.tokens}
          label={`${isolate(usage.model)}, ${describe(usage, meId())}`}
        />
      ),
    },
    { header: 'Pricing', cell: (usage) => <Pricing usage={usage} /> },
    {
      header: 'Date',
      cell: (usage) => (
        <DateTime value={usage.occurred_at} class='text-v2-text-text-muted' />
      ),
    },
  ]
  return (
    <LedgerTable caption='Usage activity' columns={columns} rows={props.rows} />
  )
}

const roleOptions: { value: UsageRole; label: string }[] = [
  { value: 'any', label: 'All activity' },
  { value: 'borrower', label: 'Providers you used' },
  { value: 'lender', label: 'Your providers used by others' },
]

export function Activity() {
  const [role, setRole] = createSignal<UsageRole>('any')
  const usage = useUsage(role)
  return (
    <div class='flex min-w-0 flex-col gap-4'>
      <FilterSelect
        options={roleOptions}
        value={role()}
        onValue={(value) => {
          const next = roleOptions.find((option) => option.value === value)
          if (next) setRole(next.value)
        }}
      />
      <PagedSection
        query={usage}
        loadingLabel='Loading activity…'
        errorTitle="Couldn't load activity."
        empty={
          <EmptyState
            title='No activity yet'
            description='Requests through shared providers, yours or your friends’, appear here with their token counts and cost.'
          />
        }
      >
        {(rows) => <UsageLedger rows={rows()} />}
      </PagedSection>
    </div>
  )
}
