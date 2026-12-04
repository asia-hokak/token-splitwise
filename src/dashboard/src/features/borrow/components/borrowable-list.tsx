import type { components } from '@token-splitwise/sdk'
import { Button } from '@/components/ui/button'
import { dotted } from '@/components/dotted'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { providerKindLabels } from '@/components/provider-kind'
import { StatusBadge } from '@/components/share-status'
import { formatPeriod } from '@/components/share-terms'
import { accessStatus, canAsk } from '../data/data'
import { useBorrow } from './borrow-provider'
import { GroupMembers } from './group-members'

type Borrowable = components['schemas']['Borrowable']

const MODELS_SHOWN = 3

function PrimaryAction({ borrowable }: { borrowable: Borrowable }) {
  const { setDialog } = useBorrow()
  const { owner, provider } = borrowable
  if (canAsk(borrowable)) {
    return (
      <Button
        size='sm'
        variant='outline'
        aria-label={`Ask ${owner.display_name} for ${provider.display_name}`}
        onClick={() => setDialog({ type: 'ask', borrowable })}
      >
        Ask
      </Button>
    )
  }
  if (borrowable.usable && borrowable.share) {
    return (
      <Button
        size='sm'
        variant='outline'
        aria-label={`Use ${provider.display_name}`}
        onClick={() => setDialog({ type: 'use', borrowable })}
      >
        Use
      </Button>
    )
  }
  return null
}

function Via({ via }: { via: Borrowable['via'] }) {
  // A user via is always the owner, who is already named.
  if (via.type === 'user') return 'via friend'
  const name = via.display_name ?? 'A group'
  return (
    <>
      {via.display_name ? `via group ${name}` : 'via a group'}{' '}
      <GroupMembers groupId={via.id} name={name} />
    </>
  )
}

function Models({ models }: { models: Borrowable['provider']['models'] }) {
  const hidden = models.length - MODELS_SHOWN
  return (
    <>
      {models
        .slice(0, MODELS_SHOWN)
        .map((model) => model.display_name ?? model.id)
        .join(', ')}
      {hidden > 0 && ` +${hidden} more`}
    </>
  )
}

function meta({ provider, owner, via, remaining, share }: Borrowable) {
  const requestLimit = share?.terms.request_limit
  return dotted([
    providerKindLabels[provider.kind],
    `${owner.display_name} @${owner.handle}`,
    <Via via={via} />,
    <Models models={provider.models} />,
    share &&
      (remaining ? (
        <>
          <Money value={remaining} /> left
        </>
      ) : (
        'No USD cap'
      )),
    share &&
      requestLimit !== undefined &&
      `${share.requests_used.toLocaleString()} of ${requestLimit.toLocaleString()} requests used`,
    share && formatPeriod(share.terms),
  ])
}

export function BorrowableList({ data }: { data: Borrowable[] }) {
  return (
    <RowList label='Providers shared with you'>
      {data.map((borrowable) => (
        <ListRow
          key={`${borrowable.provider.id}:${borrowable.via.type}:${borrowable.via.id}`}
          title={borrowable.provider.display_name}
          meta={meta(borrowable)}
          status={<StatusBadge status={accessStatus(borrowable)} />}
          action={<PrimaryAction borrowable={borrowable} />}
        />
      ))}
    </RowList>
  )
}
