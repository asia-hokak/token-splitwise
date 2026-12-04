import { Show } from 'solid-js'
import type { components } from '@token-splitwise/sdk'
import { Money } from '@/components/money'
import { formatCount, formatCountOf, formatPeriod } from '@/lib/format'

type ShareTerms = components['schemas']['ShareTerms']

export function formatLimits({
  usd_limit,
  request_limit,
}: Pick<ShareTerms, 'usd_limit' | 'request_limit'>) {
  if (!usd_limit && request_limit === undefined) return 'No cap'
  return (
    <>
      Limit {usd_limit && <Money value={usd_limit} />}
      {usd_limit && request_limit !== undefined && ', '}
      {request_limit !== undefined && formatCountOf(request_limit, 'request')}
    </>
  )
}

export function ShareTermsSummary(props: { terms: ShareTerms }) {
  return (
    <dl class='grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-[6px] border border-v2-border-border-base p-3 text-[13px] text-v2-text-text-base'>
      <dt class='text-v2-text-text-muted'>Period</dt>
      <dd>{formatPeriod(props.terms)}</dd>
      <dt class='text-v2-text-text-muted'>USD limit</dt>
      <dd>
        <Show when={props.terms.usd_limit} fallback='No cap'>
          {(limit) => <Money value={limit()} />}
        </Show>
      </dd>
      <dt class='text-v2-text-text-muted'>Request limit</dt>
      <dd>
        {props.terms.request_limit === undefined
          ? 'No cap'
          : formatCount(props.terms.request_limit)}
      </dd>
      <dt class='text-v2-text-text-muted'>Output tokens</dt>
      <dd>
        {props.terms.max_output_tokens
          ? `${formatCount(props.terms.max_output_tokens)} per request`
          : 'No cap'}
      </dd>
      <dt class='text-v2-text-text-muted'>Models</dt>
      <dd class='wrap-anywhere'>
        {props.terms.models.map((model, index) => (
          <>
            {index > 0 && ', '}
            <bdi>{model}</bdi>
          </>
        ))}
      </dd>
    </dl>
  )
}
