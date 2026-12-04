import type { components } from '@token-splitwise/sdk'
import { LoaderCircle, Pause, Play } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { dotted } from '@/components/dotted'
import { ListRow, RowList } from '@/components/list-row'
import { Money } from '@/components/money'
import { errorMessage, toastError } from '@/components/paged-section'
import { StatusBadge, shareStatuses } from '@/components/share-status'
import { formatPeriod } from '@/components/share-terms'
import { useChangeShareState } from '../api'
import { approvalModeLabels, canEditShare, stateActions } from '../data/data'
import { useLend } from './lend-provider'

type Share = components['schemas']['Share']

function granteeName(share: Share) {
  return (
    share.grantee.display_name ??
    (share.grantee.type === 'group' ? 'A group' : 'A friend')
  )
}

function PauseResumeButton({
  share,
  name,
  action,
}: {
  share: Share
  name: string
  action: 'pause' | 'resume'
}) {
  const changeState = useChangeShareState()
  const Icon = action === 'pause' ? Pause : Play
  const label = action === 'pause' ? 'Pause' : 'Resume'

  const run = async () => {
    try {
      await changeState.mutateAsync({ shareId: share.id, action })
      toast.success(action === 'pause' ? `Paused ${name}.` : `Resumed ${name}.`)
    } catch (error) {
      toastError(error, errorMessage(error))
    }
  }

  return (
    <Button
      size='sm'
      variant='outline'
      aria-label={`${label} ${name}`}
      disabled={changeState.isPending}
      aria-busy={changeState.isPending}
      onClick={() => void run()}
    >
      {changeState.isPending ? (
        <LoaderCircle aria-hidden className='animate-spin' />
      ) : (
        <Icon aria-hidden />
      )}
      {label}
    </Button>
  )
}

function ShareRow({ share }: { share: Share }) {
  const { setDialog } = useLend()
  const name = `${share.provider.display_name} for ${granteeName(share)}`
  const actions = stateActions(share.status)
  const toggle = actions.find(
    (action): action is 'pause' | 'resume' => action !== 'revoke'
  )
  const { terms } = share
  const used = share.requests_used.toLocaleString()

  return (
    <ListRow
      title={name}
      meta={dotted([
        share.grantee.type === 'group' ? 'Group' : 'Friend',
        <>
          <Money value={share.spent} />
          {terms.usd_limit && (
            <>
              {' of '}
              <Money value={terms.usd_limit} />
            </>
          )}{' '}
          spent
        </>,
        terms.request_limit === undefined
          ? `${used} requests`
          : `${used} of ${terms.request_limit.toLocaleString()} requests`,
        formatPeriod(terms),
        `Approval: ${approvalModeLabels[share.approval_mode]}`,
      ])}
      status={<StatusBadge status={shareStatuses[share.status]} />}
      action={
        toggle && (
          <PauseResumeButton share={share} name={name} action={toggle} />
        )
      }
      menu={[
        ...(canEditShare(share.status)
          ? [
              {
                label: 'Edit',
                onSelect: () => setDialog({ type: 'share-edit', share }),
              },
            ]
          : []),
        ...(actions.includes('revoke')
          ? [
              {
                label: 'Revoke',
                destructive: true,
                onSelect: () => setDialog({ type: 'share-revoke', share }),
              },
            ]
          : []),
      ]}
    />
  )
}

export function SharesList({ data }: { data: Share[] }) {
  return (
    <RowList label='Your shares'>
      {data.map((share) => (
        <ShareRow key={share.id} share={share} />
      ))}
    </RowList>
  )
}
