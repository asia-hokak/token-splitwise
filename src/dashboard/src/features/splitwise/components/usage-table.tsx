import { Fragment, useId, useMemo, useState } from 'react'
import { createColumnHelper, useTable } from '@tanstack/react-table'
import { CircleAlert } from 'lucide-react'
import { useMe } from '@/hooks/use-me'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { DateTime } from '@/components/date-time'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import { type UsageEvent, type UsageRole, nameFor, useUsage } from '../queries'
import { GroupLabel } from './group-label'
import { LedgerEntry, LedgerNote } from './ledger-entry'

const tokenCount = new Intl.NumberFormat()
// Exact counts would push the ledger past a desktop width; they stay in the
// button's description and its popover.
const compactTokenCount = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
})

const shortLabels: Record<string, string> = { Input: 'In', Output: 'Out' }

function Tokens({
  tokens,
  label,
}: {
  tokens: UsageEvent['tokens']
  label: string
}) {
  const exactId = useId()
  const headingId = useId()
  if (!tokens) {
    return <span className='text-xs text-muted-foreground'>Not reported</span>
  }
  const always: [string, number][] = [
    ['Input', tokens.input],
    ['Output', tokens.output],
  ]
  const billedOnly: [string, number][] = [
    ['Cache read', tokens.cache_read],
    ['Cache write', tokens.cache_write],
    ['Reasoning', tokens.reasoning],
    ...Object.entries(tokens.other ?? {}),
  ]
  const all = [...always, ...billedOnly]
  const shown = [...always, ...billedOnly.filter(([, count]) => count > 0)]
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant='ghost'
          aria-label={`Token details for ${label}`}
          aria-describedby={exactId}
          className='-mx-1 flex h-auto w-max max-w-56 flex-wrap justify-start gap-x-2 gap-y-0 rounded-sm px-1 py-0 text-xs leading-4 font-normal'
        >
          {shown.map(([name, count]) => (
            <span key={name} className='flex gap-1'>
              <span className='text-muted-foreground'>
                {shortLabels[name] ?? name}
              </span>
              <span className='tabular-nums'>
                {compactTokenCount.format(count)}
              </span>
            </span>
          ))}
          <span id={exactId} className='sr-only'>
            {shown
              .map(([name, count]) => `${name} ${tokenCount.format(count)}`)
              .join('; ')}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align='start'
        collisionPadding={8}
        aria-labelledby={headingId}
        className='flex w-56 max-w-[calc(100vw-2rem)] flex-col gap-2 p-3'
      >
        <h3 id={headingId} className='text-sm font-semibold'>
          Token details
        </h3>
        <dl className='grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm'>
          {all.map(([name, count]) => (
            <Fragment key={name}>
              <dt className='wrap-anywhere text-muted-foreground'>{name}</dt>
              <dd className='text-end tabular-nums'>
                {tokenCount.format(count)}
              </dd>
            </Fragment>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  )
}

const isPriced = (usage: UsageEvent) =>
  usage.resolution === 'resolved' && !!usage.cost

function Cost({ usage }: { usage: UsageEvent }) {
  if (isPriced(usage) && usage.cost) return <Money value={usage.cost} />
  return (
    <Badge variant='outline'>
      <CircleAlert className='text-warning' aria-hidden />
      Unresolved
    </Badge>
  )
}

const unresolvedReasons: Partial<Record<UsageEvent['resolution'], string>> = {
  unresolved_pricing: 'No official price',
  unresolved_usage: 'Usage not reported',
}

function Pricing({ usage }: { usage: UsageEvent }) {
  const notes = [
    !isPriced(usage) &&
      (unresolvedReasons[usage.resolution] ?? 'Cost not available'),
    usage.pricing?.source,
    usage.pricing && `Version ${usage.pricing.version}`,
    isPriced(usage) && usage.subscription_equivalent && 'API-equivalent value',
  ].filter((note): note is string => !!note)
  if (notes.length === 0) {
    return <span className='text-muted-foreground'>—</span>
  }
  return (
    <div className='w-max max-w-40 text-xs leading-4 wrap-anywhere whitespace-normal text-muted-foreground'>
      {notes.map((note, index) => (
        <Fragment key={index}>
          {index > 0 && ' · '}
          <span>{note}</span>
        </Fragment>
      ))}
    </div>
  )
}

function describe(usage: UsageEvent, meId: string | undefined) {
  if (usage.own_resource) return 'Your own provider · no debt'
  if (usage.lender.id === meId) {
    return `${usage.borrower.display_name} used your provider`
  }
  return `${nameFor(usage.borrower, meId)} used ${usage.lender.display_name}’s provider`
}

const helper = createColumnHelper<DataTableFeatures, UsageEvent>()

function UsageLedger({ rows }: { rows: UsageEvent[] }) {
  const meId = useMe().data?.id
  const columns = useMemo(
    () =>
      helper.columns([
        helper.display({
          id: 'request',
          header: 'Request',
          meta: { className: 'w-full' },
          cell: ({ row }) => {
            const usage = row.original
            return (
              <LedgerEntry>
                <span className='font-medium'>{usage.model}</span>
                <LedgerNote>{describe(usage, meId)}</LedgerNote>
                <GroupLabel groupId={usage.group_id} />
                {usage.outcome && usage.outcome !== 'completed' && (
                  <LedgerNote>
                    {usage.outcome === 'cancelled'
                      ? 'Cancelled'
                      : 'Upstream error'}
                  </LedgerNote>
                )}
              </LedgerEntry>
            )
          },
        }),
        helper.display({
          id: 'cost',
          header: 'Cost',
          meta: { className: 'text-end' },
          cell: ({ row }) => <Cost usage={row.original} />,
        }),
        helper.display({
          id: 'tokens',
          header: 'Tokens',
          cell: ({ row }) => (
            <Tokens
              tokens={row.original.tokens}
              label={`${row.original.model}, ${describe(row.original, meId)}`}
            />
          ),
        }),
        helper.display({
          id: 'pricing',
          header: 'Pricing',
          cell: ({ row }) => <Pricing usage={row.original} />,
        }),
        helper.display({
          id: 'date',
          header: 'Date',
          cell: ({ row }) => (
            <DateTime
              value={row.original.occurred_at}
              className='text-muted-foreground'
            />
          ),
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
  return <DataTable table={table} caption='Usage activity' />
}

const roleLabels: Record<UsageRole, string> = {
  any: 'All activity',
  borrower: 'Providers you used',
  lender: 'Your providers used by others',
}

function isUsageRole(value: string): value is UsageRole {
  return Object.hasOwn(roleLabels, value)
}

export function UsageTable() {
  const roleId = useId()
  const [role, setRole] = useState<UsageRole>('any')
  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <Label htmlFor={roleId}>Show</Label>
        <NativeSelect
          id={roleId}
          className='w-full sm:w-64'
          value={role}
          onChange={(event) => {
            if (isUsageRole(event.target.value)) setRole(event.target.value)
          }}
        >
          {Object.entries(roleLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </div>
      <UsageResults role={role} />
    </div>
  )
}

function UsageResults({ role }: { role: UsageRole }) {
  const usage = useUsage(role)

  return (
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
      {(rows) => <UsageLedger rows={rows} />}
    </PagedSection>
  )
}
