import { Fragment, useId, useMemo, useState } from 'react'
import { createColumnHelper, useTable } from '@tanstack/react-table'
import { CircleAlert } from 'lucide-react'
import { useMe } from '@/hooks/use-me'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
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
// Exact counts would push the ledger past a desktop width; the exact count
// stays in the accessible text and the title.
const compactTokenCount = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
})

function Tokens({ tokens }: { tokens: UsageEvent['tokens'] }) {
  if (!tokens) {
    return <span className='text-xs text-muted-foreground'>Not reported</span>
  }
  const billedOnly: [string, number][] = [
    ['Cache read', tokens.cache_read],
    ['Cache write', tokens.cache_write],
    ['Reasoning', tokens.reasoning],
    ...Object.entries(tokens.other ?? {}),
  ]
  const rows: [string, number][] = [
    ['In', tokens.input],
    ['Out', tokens.output],
    ...billedOnly.filter(([, count]) => count > 0),
  ]
  return (
    <dl className='flex w-max max-w-56 flex-wrap gap-x-2 text-xs leading-4'>
      {rows.map(([label, count]) => (
        <div key={label} className='flex gap-1'>
          <dt className='text-muted-foreground'>{label}</dt>
          <dd className='tabular-nums' title={tokenCount.format(count)}>
            <span aria-hidden>{compactTokenCount.format(count)}</span>
            <span className='sr-only'>{tokenCount.format(count)}</span>
          </dd>
        </div>
      ))}
    </dl>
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
          cell: ({ row }) => <Tokens tokens={row.original.tokens} />,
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
