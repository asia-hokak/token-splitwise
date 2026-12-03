import type { components } from '@token-splitwise/sdk'
import { Money } from '@/components/money'

type ShareTerms = components['schemas']['ShareTerms']

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

export function formatDate(timestamp: string) {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? '—' : dateFormat.format(date)
}

export function formatPeriod(terms: Pick<ShareTerms, 'starts_at' | 'ends_at'>) {
  const end = formatDate(terms.ends_at)
  return terms.starts_at
    ? `${formatDate(terms.starts_at)} – ${end}`
    : `Until ${end}`
}

export function ShareLimits({ terms }: { terms: ShareTerms }) {
  const capped =
    terms.usd_limit !== undefined || terms.request_limit !== undefined
  if (!capped) return <span className='text-muted-foreground'>No cap</span>
  return (
    <span className='flex flex-col'>
      {terms.usd_limit && <Money value={terms.usd_limit} />}
      {terms.request_limit !== undefined && (
        <span className='text-xs text-muted-foreground'>
          {terms.request_limit.toLocaleString()} requests
        </span>
      )}
    </span>
  )
}

export function ShareTermsSummary({ terms }: { terms: ShareTerms }) {
  return (
    <dl className='grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-md border p-3 text-sm'>
      <dt className='text-muted-foreground'>Period</dt>
      <dd>{formatPeriod(terms)}</dd>
      <dt className='text-muted-foreground'>USD limit</dt>
      <dd>{terms.usd_limit ? <Money value={terms.usd_limit} /> : 'No cap'}</dd>
      <dt className='text-muted-foreground'>Request limit</dt>
      <dd>{terms.request_limit?.toLocaleString() ?? 'No cap'}</dd>
      <dt className='text-muted-foreground'>Output tokens</dt>
      <dd>
        {terms.max_output_tokens
          ? `${terms.max_output_tokens.toLocaleString()} per request`
          : 'No cap'}
      </dd>
      <dt className='text-muted-foreground'>Models</dt>
      <dd className='break-all'>{terms.models.join(', ')}</dd>
    </dl>
  )
}
