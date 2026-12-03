import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ShareTermsSummary } from '@/components/share-terms'
import { useAcceptCounterOffer } from '../api'
import { AskDialog } from './ask-dialog'
import { useBorrow } from './borrow-provider'

export function BorrowDialogs() {
  const { dialog, setDialog } = useBorrow()
  const acceptCounter = useAcceptCounterOffer()
  const close = (open: boolean) => {
    if (!open) setDialog(null)
  }

  if (dialog?.type === 'ask') {
    return (
      <AskDialog
        key={dialog.borrowable.provider.id}
        borrowable={dialog.borrowable}
        open
        onOpenChange={close}
      />
    )
  }

  const counterTerms =
    dialog?.type === 'accept-counter' ? dialog.request.counter_terms : undefined
  if (dialog?.type === 'accept-counter' && counterTerms) {
    const { request, providerName } = dialog
    const owner = request.owner.display_name
    return (
      <ConfirmDialog
        open
        onOpenChange={close}
        title={`Accept ${owner}'s counter-offer for ${providerName}?`}
        description='Access starts on these terms. Usage you incur is billable to you.'
        confirmLabel='Accept counter-offer'
        onConfirm={async () => {
          await acceptCounter.mutateAsync(request.id)
          toast.success(`You can now use ${providerName}.`)
        }}
      >
        <ShareTermsSummary terms={counterTerms} />
      </ConfirmDialog>
    )
  }

  return null
}
