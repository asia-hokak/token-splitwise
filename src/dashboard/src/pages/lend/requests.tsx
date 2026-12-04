import { For, Show } from 'solid-js'
import type { components } from '@token-splitwise/sdk'
import { confirm } from '@/components/confirm'
import { DateOnly } from '@/components/date-time'
import { dotted } from '@/components/dotted'
import { showDialog } from '@/components/focus'
import { ListRow, RowList } from '@/components/list-row'
import { PagedSection } from '@/components/paged-section'
import { ShareRequestStatus } from '@/components/share-status'
import { ShareTermsSummary, formatLimits } from '@/components/share-terms'
import { EmptyState } from '@/components/states'
import { formatPeriod, isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { CounterDialog } from './counter-dialog'
import {
  useAcceptRequest,
  useDeclineRequest,
  useIncomingRequests,
  useProviderIndex,
} from './queries'
import { Section } from './section'

type Provider = components['schemas']['Provider']
type ShareRequest = components['schemas']['ShareRequest']

function RequestRow(props: {
  request: ShareRequest
  provider: Provider | undefined
}) {
  const dialog = useDialog()
  const accept = useAcceptRequest()
  const decline = useDeclineRequest()
  const request = () => props.request
  const requester = () => request().requester.display_name
  const providerName = () => props.provider?.display_name ?? 'your provider'
  const about = () =>
    `request from ${isolate(requester())} for ${isolate(providerName())}`

  async function confirmAccept() {
    const { id, group, terms } = request()
    const accepted = await confirm(dialog, {
      title: (
        <>
          Accept <bdi>{requester()}</bdi>'s request for{' '}
          <bdi>{providerName()}</bdi>?
        </>
      ),
      description: group ? (
        <>
          Access starts now on these terms. The share goes to the whole group{' '}
          <bdi>{group.name}</bdi>: every member can use{' '}
          <bdi>{providerName()}</bdi>, not only <bdi>{requester()}</bdi>.
        </>
      ) : (
        'Access starts now on these terms.'
      ),
      body: <ShareTermsSummary terms={terms} />,
      confirmLabel: 'Accept request',
      onConfirm: async () => {
        await accept.mutateAsync(id)
      },
    })
    if (!accepted) return
    notify({
      variant: 'success',
      title: group
        ? `Every member of ${isolate(group.name)} can now use ${isolate(providerName())}.`
        : `${isolate(requester())} can now use ${isolate(providerName())}.`,
    })
  }

  async function confirmDecline() {
    const { id } = request()
    const declined = await confirm(dialog, {
      title: (
        <>
          Decline <bdi>{requester()}</bdi>'s request for{' '}
          <bdi>{providerName()}</bdi>?
        </>
      ),
      description: 'They are notified and can send a new request later.',
      confirmLabel: 'Decline request',
      danger: true,
      onConfirm: async () => {
        await decline.mutateAsync(id)
      },
    })
    if (declined) notify({ variant: 'success', title: 'Request declined.' })
  }

  return (
    <ListRow
      title={requester()}
      subject={about()}
      meta={dotted([
        `@${request().requester.handle}`,
        request().group && (
          <>
            for group <bdi>{request().group?.name}</bdi>
          </>
        ),
        props.provider ? (
          <bdi class='text-v2-text-text-base'>
            {props.provider.display_name}
          </bdi>
        ) : (
          'Name unavailable'
        ),
        formatLimits(request().terms),
        formatPeriod(request().terms),
        <DateOnly value={request().created_at} />,
        request().message ? (
          <>
            “<bdi>{request().message}</bdi>”
          </>
        ) : undefined,
      ])}
      status={<ShareRequestStatus status={request().status} />}
      action={
        <Show when={request().status === 'pending'}>
          <Button
            size='small'
            variant='contrast'
            aria-label={`Accept ${about()}`}
            onClick={() => void confirmAccept()}
          >
            Accept
          </Button>
        </Show>
      }
      menu={
        request().status === 'pending'
          ? [
              {
                label: 'Counter',
                onSelect: () =>
                  showDialog(dialog, () => (
                    <CounterDialog
                      request={request()}
                      provider={props.provider}
                    />
                  )),
              },
              {
                label: 'Decline',
                danger: true,
                onSelect: () => void confirmDecline(),
              },
            ]
          : []
      }
    />
  )
}

export function RequestsSection() {
  const requests = useIncomingRequests()
  const providers = useProviderIndex()

  return (
    <Section id='requests-heading' title='Requests for your providers'>
      <PagedSection
        query={requests}
        loadingLabel='Loading requests…'
        errorTitle="Couldn't load requests."
        empty={
          <EmptyState
            icon='archive'
            title='No requests'
            description='When someone asks for access to one of your providers, it appears here.'
          />
        }
      >
        {(items) => (
          <RowList label='Requests for your providers'>
            <For each={items()}>
              {(request) => (
                <RequestRow
                  request={request}
                  provider={providers().get(request.provider_id)}
                />
              )}
            </For>
          </RowList>
        )}
      </PagedSection>
    </Section>
  )
}
