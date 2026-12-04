import type { components } from '@token-splitwise/sdk'
import { formatDate } from '@/components/date-time'
import { Money } from '@/components/money'

type ShareTerms = components['schemas']['ShareTerms']

export function formatPeriod(terms: Pick<ShareTerms, 'starts_at' | 'ends_at'>) {
  const end = formatDate(terms.ends_at)
  return terms.starts_at
    ? `${formatDate(terms.starts_at)} – ${end}`
    : `Until ${end}`
}

export function formatLimits({
  usd_limit,
  request_limit,
}: Pick<ShareTerms, 'usd_limit' | 'request_limit'>) {
  if (!usd_limit && request_limit === undefined) return 'No cap'
  return (
    <>
      Limit {usd_limit && <Money value={usd_limit} />}
      {usd_limit && request_limit !== undefined && ', '}
      {request_limit !== undefined &&
        `${request_limit.toLocaleString()} requests`}
    </>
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
      <dd className='wrap-anywhere'>{terms.models.join(', ')}</dd>
    </dl>
  )
}
