import { For, Show } from 'solid-js'
import { confirm } from '@/components/confirm'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { ListRow, RowList } from '@/components/list-row'
import { ShareRequestStatus } from '@/components/share-status'
import { ShareTermsSummary, formatLimits } from '@/components/share-terms'
import { formatPeriod, isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { type ShareRequest, useRespondToCounterOffer } from './queries'

function RequestRow(props: {
  request: ShareRequest
  providerName: string | undefined
}) {
  const dialog = useDialog()
  const respond = useRespondToCounterOffer()
  const { request } = props
  const owner = request.owner.display_name
  const name = () => props.providerName ?? `${isolate(owner)}'s provider`
  const counter = () =>
    request.status === 'countered' ? request.counter_terms : undefined

  const decide = (decision: 'accept' | 'decline') => {
    const accept = decision === 'accept'
    const terms = counter()
    void confirm(dialog, {
      title: (
        <>
          {accept ? 'Accept' : 'Decline'} <bdi>{owner}</bdi>'s counter-offer for{' '}
          <bdi>{name()}</bdi>?
        </>
      ),
      description: accept ? (
        request.group ? (
          <>
            Access starts on these terms for the whole group{' '}
            <bdi>{request.group.name}</bdi>: every member can use{' '}
            <bdi>{name()}</bdi>. Usage you incur is billable to you.
          </>
        ) : (
          'Access starts on these terms. Usage you incur is billable to you.'
        )
      ) : (
        'The request closes. You can ask again with different terms.'
      ),
      body: accept && terms ? <ShareTermsSummary terms={terms} /> : undefined,
      confirmLabel: accept ? 'Accept counter-offer' : 'Decline counter-offer',
      danger: !accept,
      onConfirm: async () => {
        await respond.mutateAsync({ requestId: request.id, decision })
        notify({
          variant: 'success',
          title: `${accept ? 'Accepted' : 'Declined'} ${isolate(owner)}'s counter-offer.`,
        })
      },
    })
  }

  return (
    <ListRow
      title={name()}
      meta={dotted([
        props.providerName === undefined && 'Name unavailable',
        <>
          Asked <bdi>{owner}</bdi> on <DateOnly value={request.created_at} />
        </>,
        request.group && (
          <>
            for group <bdi>{request.group.name}</bdi>
          </>
        ),
        formatLimits(request.terms),
        formatPeriod(request.terms),
      ])}
      status={<ShareRequestStatus status={request.status} />}
      action={
        <Show when={counter()}>
          <Button
            variant='contrast'
            aria-label={`Review counter-offer for ${isolate(name())}`}
            onClick={() => decide('accept')}
          >
            Review counter-offer
          </Button>
        </Show>
      }
      menu={
        counter()
          ? [
              {
                label: 'Decline counter-offer',
                danger: true,
                onSelect: () => decide('decline'),
              },
            ]
          : []
      }
    />
  )
}

export function OutgoingRequestsList(props: {
  items: ShareRequest[]
  providerNames: ReadonlyMap<string, string>
}) {
  return (
    <RowList label='Your access requests'>
      <For each={props.items}>
        {(request) => (
          <RequestRow
            request={request}
            providerName={props.providerNames.get(request.provider_id)}
          />
        )}
      </For>
    </RowList>
  )
}
