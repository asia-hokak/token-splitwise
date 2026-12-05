import { For } from 'solid-js'
import { dotted } from '@/components/dotted'
import { showDialog } from '@/components/focus'
import { ListRow, RowList, type RowMenuItem } from '@/components/list-row'
import { Money } from '@/components/money'
import { StatusBadge } from '@/components/share-status'
import {
  formatCount,
  formatCountOf,
  formatDate,
  formatPeriod,
  isolate,
  providerKindLabels,
} from '@/lib/format'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { accessStatus, canAsk, canAskAgain } from './access'
import { AskDialog } from './ask-dialog'
import { GroupMembers } from './group-members'
import type { Borrowable } from './queries'
import { UseDialog } from './use-dialog'

const MODELS_SHOWN = 3

// A lender's shares of one provider are separate rows; the end date tells
// their names apart.
function shareSubject(
  provider: Borrowable['provider'],
  share: NonNullable<Borrowable['share']>
) {
  return `${isolate(provider.display_name)} until ${formatDate(share.terms.ends_at)}`
}

function PrimaryAction(props: { borrowable: Borrowable }) {
  const dialog = useDialog()
  const { owner, provider, share } = props.borrowable
  if (canAsk(props.borrowable)) {
    return (
      <Button
        variant='outline'
        aria-label={`Ask ${isolate(owner.display_name)} for ${isolate(provider.display_name)}`}
        onClick={() =>
          void showDialog(dialog, () => (
            <AskDialog borrowable={props.borrowable} />
          ))
        }
      >
        Ask
      </Button>
    )
  }
  if (props.borrowable.usable && share) {
    return (
      <Button
        variant='outline'
        aria-label={`Use ${shareSubject(provider, share)}`}
        onClick={() =>
          void showDialog(dialog, () => (
            <UseDialog provider={provider} share={share} />
          ))
        }
      >
        Use
      </Button>
    )
  }
  return null
}

function Via(props: { via: Borrowable['via'] }) {
  // A user via is always the owner, who is already named.
  if (props.via.type === 'user') return 'via friend'
  const name = props.via.display_name
  return (
    <>
      {name ? (
        <>
          via group <bdi>{name}</bdi>
        </>
      ) : (
        'via a group'
      )}{' '}
      <GroupMembers groupId={props.via.id} name={name ?? 'A group'} />
    </>
  )
}

function models(list: Borrowable['provider']['models']) {
  const hidden = list.length - MODELS_SHOWN
  return (
    <>
      {list.slice(0, MODELS_SHOWN).map((model, index) => (
        <>
          {index > 0 && ', '}
          <bdi>{model.display_name ?? model.id}</bdi>
        </>
      ))}
      {hidden > 0 && ` +${hidden} more`}
    </>
  )
}

function meta({ provider, owner, via, remaining, share }: Borrowable) {
  const requestLimit = share?.terms.request_limit
  return dotted([
    providerKindLabels[provider.kind],
    <>
      <bdi>{owner.display_name}</bdi> @{owner.handle}
    </>,
    <Via via={via} />,
    models(provider.models),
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
      `${formatCount(share.requests_used)} of ${formatCountOf(requestLimit, 'request')} used`,
    share && formatPeriod(share.terms),
  ])
}

export function BorrowableList(props: { items: Borrowable[] }) {
  const dialog = useDialog()
  const menu = (borrowable: Borrowable): RowMenuItem[] =>
    canAskAgain(borrowable)
      ? [
          {
            label: 'Ask for different terms',
            onSelect: () =>
              void showDialog(dialog, () => (
                <AskDialog borrowable={borrowable} />
              )),
          },
        ]
      : []
  return (
    <RowList label='Providers shared with you'>
      <For each={props.items}>
        {(borrowable) => (
          <ListRow
            title={borrowable.provider.display_name}
            subject={
              borrowable.share &&
              shareSubject(borrowable.provider, borrowable.share)
            }
            meta={meta(borrowable)}
            status={<StatusBadge display={accessStatus(borrowable)} />}
            action={<PrimaryAction borrowable={borrowable} />}
            menu={menu(borrowable)}
          />
        )}
      </For>
    </RowList>
  )
}
