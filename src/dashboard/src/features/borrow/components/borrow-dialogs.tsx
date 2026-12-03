import { lazy } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ShareTermsSummary } from '@/components/share-terms'
import { useRespondToCounterOffer } from '../api'
import { useBorrow } from './borrow-provider'

const AskDialog = lazy(() =>
  import('./ask-dialog').then((m) => ({ default: m.AskDialog }))
)

const UseDialog = lazy(() =>
  import('./use-dialog').then((m) => ({ default: m.UseDialog }))
)

export function BorrowDialogs() {
  const { dialog, setDialog } = useBorrow()
  const respond = useRespondToCounterOffer()
  const close = (open: boolean) => {
    if (!open) setDialog(null)
  }

  if (!dialog) return null

  if (dialog.type === 'ask') {
    return (
      <AskDialog
        key={dialog.borrowable.provider.id}
        borrowable={dialog.borrowable}
        open
        onOpenChange={close}
      />
    )
  }

  if (dialog.type === 'use') {
    return (
      <UseDialog borrowable={dialog.borrowable} open onOpenChange={close} />
    )
  }

  const { request, providerName } = dialog
  const owner = request.owner.display_name
  const accept = dialog.type === 'accept-counter'

  return (
    <ConfirmDialog
      open
      onOpenChange={close}
      title={
        accept
          ? `Accept ${owner}'s counter-offer for ${providerName}?`
          : `Decline ${owner}'s counter-offer for ${providerName}?`
      }
      description={
        accept
          ? request.group
            ? `Access starts on these terms for the whole group ${request.group.name}: every member can use ${providerName}. Usage you incur is billable to you.`
            : 'Access starts on these terms. Usage you incur is billable to you.'
          : 'The request closes. You can ask again with different terms.'
      }
      confirmLabel={accept ? 'Accept counter-offer' : 'Decline counter-offer'}
      destructive={!accept}
      onConfirm={async () => {
        await respond.mutateAsync({
          requestId: request.id,
          decision: accept ? 'accept' : 'decline',
        })
        toast.success(
          `${accept ? 'Accepted' : 'Declined'} ${owner}'s counter-offer.`
        )
      }}
    >
      {request.counter_terms && (
        <ShareTermsSummary terms={request.counter_terms} />
      )}
    </ConfirmDialog>
  )
}
