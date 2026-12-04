import { For, Show, createSignal } from 'solid-js'
import type { components } from '@token-splitwise/sdk'
import { confirm } from '@/components/confirm'
import { dotted } from '@/components/dotted'
import { showDialog } from '@/components/focus'
import { ListRow, RowList, type RowMenuItem } from '@/components/list-row'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { ShareStatus } from '@/components/share-status'
import { EmptyState } from '@/components/states'
import { errorMessage, toastError } from '@/lib/errors'
import { formatCount, formatCountOf, formatPeriod, isolate } from '@/lib/format'
import { notify } from '@/lib/notify'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import { Select } from '@/vendor/opencode-ui/src/forms/select/select'
import {
  approvalModeLabels,
  canEditShare,
  shareStatusOptions,
  stateActions,
} from './data'
import { useChangeShareState, useProviderIndex, useShares } from './queries'
import { Section } from './section'
import { ShareDialog } from './share-dialog'

type Share = components['schemas']['Share']
type ShareStatusValue = components['schemas']['ShareStatus']

type StatusFilter = ShareStatusValue | 'all'

const filterOptions: StatusFilter[] = ['all', ...shareStatusOptions]

const statusLabels: Record<StatusFilter, string> = {
  all: 'All statuses',
  scheduled: 'Scheduled',
  active: 'Active',
  paused: 'Paused',
  exhausted: 'Limit reached',
  expired: 'Expired',
  revoked: 'Revoked',
}

function granteeName(share: Share) {
  return (
    share.grantee.display_name ??
    (share.grantee.type === 'group' ? 'A group' : 'A friend')
  )
}

function requestsUsed({ requests_used, terms }: Share) {
  return terms.request_limit === undefined
    ? formatCountOf(requests_used, 'request')
    : `${formatCount(requests_used)} of ${formatCountOf(terms.request_limit, 'request')}`
}

function PauseResumeButton(props: {
  share: Share
  name: string
  action: 'pause' | 'resume'
}) {
  const changeState = useChangeShareState()
  const label = () => (props.action === 'pause' ? 'Pause' : 'Resume')

  async function run() {
    const { action, name } = props
    try {
      await changeState.mutateAsync({ shareId: props.share.id, action })
      notify({
        variant: 'success',
        title: action === 'pause' ? `Paused ${name}.` : `Resumed ${name}.`,
      })
    } catch (error) {
      toastError(error, errorMessage(error))
    }
  }

  return (
    <Button
      size='small'
      variant={changeState.isPending ? 'loading' : 'outline'}
      aria-label={`${label()} ${props.name}`}
      disabled={changeState.isPending}
      onClick={() => void run()}
    >
      {label()}
    </Button>
  )
}

function ShareRow(props: { share: Share }) {
  const dialog = useDialog()
  const changeState = useChangeShareState()
  const share = () => props.share
  const name = () =>
    `${isolate(share().provider.display_name)} for ${isolate(granteeName(share()))}`
  const toggle = () =>
    stateActions(share().status).find(
      (action): action is 'pause' | 'resume' => action !== 'revoke'
    )

  async function confirmRevoke() {
    const current = share()
    const grantee = current.grantee.display_name ?? 'this grantee'
    const revoked = await confirm(dialog, {
      title: (
        <>
          Revoke <bdi>{grantee}</bdi>'s access to{' '}
          <bdi>{current.provider.display_name}</bdi>?
        </>
      ),
      description:
        'Revoking is permanent and cancels their active requests. Usage already incurred stays billable.',
      confirmLabel: 'Revoke share',
      danger: true,
      onConfirm: async () => {
        await changeState.mutateAsync({ shareId: current.id, action: 'revoke' })
      },
    })
    if (revoked)
      notify({
        variant: 'success',
        title: `Share with ${isolate(grantee)} revoked.`,
      })
  }

  const menu = (): RowMenuItem[] => [
    ...(canEditShare(share().status)
      ? [
          {
            label: 'Edit',
            onSelect: () =>
              showDialog(dialog, () => <ShareDialog share={share()} />),
          },
        ]
      : []),
    ...(stateActions(share().status).includes('revoke')
      ? [
          {
            label: 'Revoke',
            danger: true,
            onSelect: () => void confirmRevoke(),
          },
        ]
      : []),
  ]

  return (
    <ListRow
      title={
        <>
          <bdi>{share().provider.display_name}</bdi> for{' '}
          <bdi>{granteeName(share())}</bdi>
        </>
      }
      meta={dotted([
        share().grantee.type === 'group' ? 'Group' : 'Friend',
        <>
          <Money value={share().spent} />
          <Show when={share().terms.usd_limit}>
            {(limit) => (
              <>
                {' of '}
                <Money value={limit()} />
              </>
            )}
          </Show>{' '}
          spent
        </>,
        requestsUsed(share()),
        formatPeriod(share().terms),
        `Approval: ${approvalModeLabels[share().approval_mode]}`,
      ])}
      status={<ShareStatus status={share().status} />}
      action={
        <Show when={toggle()}>
          {(action) => (
            <PauseResumeButton
              share={share()}
              name={name()}
              action={action()}
            />
          )}
        </Show>
      }
      menu={menu()}
    />
  )
}

export function SharesSection() {
  const [status, setStatus] = createSignal<ShareStatusValue | null>(null)
  const shares = useShares(status)
  const providers = useProviderIndex()
  const dialog = useDialog()

  return (
    <Section
      id='shares-heading'
      title='Your shares'
      actions={
        <div class='flex flex-wrap items-center gap-2'>
          <span
            id='share-status-filter'
            class='text-[13px] text-v2-text-text-muted'
          >
            Status
          </span>
          <Select<StatusFilter>
            aria-labelledby='share-status-filter'
            appearance='large'
            class='w-44!'
            options={filterOptions}
            current={status() ?? 'all'}
            label={(option) => statusLabels[option]}
            onSelect={(option) =>
              option && setStatus(option === 'all' ? null : option)
            }
          />
          <Button
            variant='contrast'
            icon='share'
            disabled={providers().size === 0}
            onClick={() =>
              showDialog(dialog, () => <ShareDialog share={null} />)
            }
          >
            Share a provider
          </Button>
        </div>
      }
    >
      <PagedSection
        query={shares}
        loadingLabel='Loading your shares…'
        errorTitle="Couldn't load your shares."
        empty={
          <EmptyState
            icon='share'
            title={status() ? 'No shares with this status' : 'No shares yet'}
            description='Share a provider with a friend or group to let them use it through the proxy.'
          />
        }
      >
        {(items) => (
          <RowList label='Your shares'>
            <For each={items()}>{(share) => <ShareRow share={share} />}</For>
          </RowList>
        )}
      </PagedSection>
    </Section>
  )
}
