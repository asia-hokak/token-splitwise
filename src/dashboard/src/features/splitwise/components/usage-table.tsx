import { useId, useState } from 'react'
import { CircleAlert } from 'lucide-react'
import { useMe } from '@/hooks/use-me'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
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
import { type UsageEvent, type UsageRole, nameFor, useUsage } from '../queries'
import { GroupLabel } from './group-label'

const tokenCount = new Intl.NumberFormat()

function Tokens({ tokens }: { tokens: UsageEvent['tokens'] }) {
  if (!tokens) {
    return <span className='text-muted-foreground'>Not reported</span>
  }
  const rows: [string, number][] = [
    ['Input', tokens.input],
    ['Output', tokens.output],
    ['Cache read', tokens.cache_read],
    ['Cache write', tokens.cache_write],
    ['Reasoning', tokens.reasoning],
    ...Object.entries(tokens.other ?? {}),
  ]
  return (
    <dl className='grid grid-cols-[auto_auto] gap-x-3 text-xs'>
      {rows.map(([label, count]) => (
        <div key={label} className='contents'>
          <dt className='text-muted-foreground'>{label}</dt>
          <dd className='text-end tabular-nums'>{tokenCount.format(count)}</dd>
        </div>
      ))}
    </dl>
  )
}

function Cost({ usage }: { usage: UsageEvent }) {
  if (usage.resolution === 'resolved' && usage.cost) {
    return (
      <div className='flex flex-col items-end gap-1'>
        <Money value={usage.cost} />
        {usage.subscription_equivalent && (
          <span className='text-xs text-muted-foreground'>
            API-equivalent value
          </span>
        )}
      </div>
    )
  }
  return (
    <div className='flex flex-col items-end gap-1'>
      <Badge variant='outline'>
        <CircleAlert className='text-warning' aria-hidden />
        Unresolved
      </Badge>
      <span className='text-xs text-muted-foreground'>
        {usage.resolution === 'unresolved_pricing'
          ? 'No official price'
          : usage.resolution === 'unresolved_usage'
            ? 'Usage not reported'
            : 'Cost not available'}
      </span>
    </div>
  )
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
  const me = useMe().data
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
      {(rows) => (
        <div className='rounded-md border'>
          <Table>
            <TableCaption className='sr-only'>Usage activity</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Request</TableHead>
                <TableHead>Tokens</TableHead>
                <TableHead>Pricing</TableHead>
                <TableHead className='text-end'>Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((event) => (
                <TableRow key={event.id} className='align-top'>
                  <TableCell>
                    <DateTime value={event.occurred_at} />
                  </TableCell>
                  <TableCell>
                    <p className='font-medium'>{event.model}</p>
                    <p className='w-max max-w-56 text-xs wrap-anywhere whitespace-normal text-muted-foreground'>
                      {event.own_resource
                        ? 'Your own provider · no debt'
                        : event.lender.id === me?.id
                          ? `${event.borrower.display_name} used your provider`
                          : `${nameFor(event.borrower, me?.id)} used ${event.lender.display_name}’s provider`}
                    </p>
                    <GroupLabel groupId={event.group_id} />
                    {event.outcome && event.outcome !== 'completed' && (
                      <p className='text-xs text-muted-foreground'>
                        {event.outcome === 'cancelled'
                          ? 'Cancelled'
                          : 'Upstream error'}
                      </p>
                    )}
                  </TableCell>
                  <TableCell>
                    <Tokens tokens={event.tokens} />
                  </TableCell>
                  <TableCell className='text-xs'>
                    {event.pricing ? (
                      <>
                        <p>{event.pricing.source}</p>
                        <p className='text-muted-foreground'>
                          Version {event.pricing.version}
                        </p>
                      </>
                    ) : (
                      <span className='text-muted-foreground'>—</span>
                    )}
                  </TableCell>
                  <TableCell className='text-end'>
                    <Cost usage={event} />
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
