import { createColumnHelper, useTable } from '@tanstack/react-table'
import type { components } from '@token-splitwise/sdk'
import {
  Ban,
  LoaderCircle,
  Pause,
  Pencil,
  Play,
  User,
  Users,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { Money } from '@/components/money'
import { errorMessage, toastError } from '@/components/paged-section'
import { StatusBadge, shareStatuses } from '@/components/share-status'
import { formatPeriod } from '@/components/share-terms'
import { useChangeShareState } from '../api'
import { approvalModeLabels, canEditShare, stateActions } from '../data/data'
import { useLend } from './lend-provider'

type Share = components['schemas']['Share']

const helper = createColumnHelper<DataTableFeatures, Share>()

function granteeName(share: Share) {
  return (
    share.grantee.display_name ??
    (share.grantee.type === 'group' ? 'A group' : 'A friend')
  )
}

function PauseResumeButton({
  share,
  action,
}: {
  share: Share
  action: 'pause' | 'resume'
}) {
  const changeState = useChangeShareState()
  const name = `${share.provider.display_name} for ${granteeName(share)}`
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
      size='icon-sm'
      variant='ghost'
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
    </Button>
  )
}

function ShareActions({ share }: { share: Share }) {
  const { setDialog } = useLend()
  const name = `${share.provider.display_name} for ${granteeName(share)}`
  const actions = stateActions(share.status)

  return (
    <div className='flex justify-end gap-1'>
      {canEditShare(share.status) && (
        <Button
          size='icon-sm'
          variant='ghost'
          aria-label={`Edit share of ${name}`}
          onClick={() => setDialog({ type: 'share-edit', share })}
        >
          <Pencil aria-hidden />
        </Button>
      )}
      {actions.includes('pause') && (
        <PauseResumeButton share={share} action='pause' />
      )}
      {actions.includes('resume') && (
        <PauseResumeButton share={share} action='resume' />
      )}
      {actions.includes('revoke') && (
        <Button
          size='icon-sm'
          variant='ghost'
          aria-label={`Revoke ${name}`}
          onClick={() => setDialog({ type: 'share-revoke', share })}
        >
          <Ban aria-hidden className='text-destructive' />
        </Button>
      )}
    </div>
  )
}

const columns = helper.columns([
  helper.display({
    id: 'provider',
    header: 'Provider',
    cell: ({ row }) => (
      <span className='block w-max max-w-56 font-medium wrap-anywhere whitespace-normal'>
        {row.original.provider.display_name}
      </span>
    ),
  }),
  helper.display({
    id: 'grantee',
    header: 'Shared with',
    cell: ({ row }) => {
      const isGroup = row.original.grantee.type === 'group'
      const Icon = isGroup ? Users : User
      return (
        <span className='inline-flex w-max max-w-56 items-center gap-1.5 wrap-anywhere whitespace-normal'>
          <Icon aria-hidden className='size-4 text-muted-foreground' />
          <span className='sr-only'>{isGroup ? 'Group' : 'Friend'}:</span>
          {granteeName(row.original)}
        </span>
      )
    },
  }),
  helper.display({
    id: 'status',
    header: 'Status',
    cell: ({ row }) => (
      <StatusBadge status={shareStatuses[row.original.status]} />
    ),
  }),
  helper.display({
    id: 'spent',
    header: 'Spent',
    cell: ({ row }) => {
      const { spent, terms } = row.original
      return (
        <span>
          <Money value={spent} />
          {terms.usd_limit && (
            <span className='text-muted-foreground'>
              {' of '}
              <Money value={terms.usd_limit} />
            </span>
          )}
        </span>
      )
    },
  }),
  helper.display({
    id: 'requests',
    header: 'Requests',
    cell: ({ row }) => {
      const { requests_used, terms } = row.original
      return (
        <span className='tabular-nums'>
          {requests_used.toLocaleString()}
          {terms.request_limit !== undefined && (
            <span className='text-muted-foreground'>
              {` of ${terms.request_limit.toLocaleString()}`}
            </span>
          )}
        </span>
      )
    },
  }),
  helper.display({
    id: 'period',
    header: 'Period',
    cell: ({ row }) => formatPeriod(row.original.terms),
  }),
  helper.display({
    id: 'approval',
    header: 'Approval',
    cell: ({ row }) => approvalModeLabels[row.original.approval_mode],
  }),
  helper.display({
    id: 'actions',
    header: () => <span className='sr-only'>Actions</span>,
    cell: ({ row }) => <ShareActions share={row.original} />,
  }),
])

export function SharesTable({ data }: { data: Share[] }) {
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId: (row) => row.id,
  })

  return <DataTable table={table} caption='Your shares' />
}
