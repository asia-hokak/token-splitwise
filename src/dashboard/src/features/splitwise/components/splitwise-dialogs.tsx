import { Suspense, lazy } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { formatExactUsd } from '@/components/money'
import { useRespondSettlement } from '../queries'
import { useSplitwise } from './splitwise-provider'

const SettleUpDialog = lazy(() =>
  import('./settle-up-dialog').then((m) => ({ default: m.SettleUpDialog }))
)

export function SplitwiseDialogs() {
  const { dialog, setDialog } = useSplitwise()
  const respondSettlement = useRespondSettlement()
  const close = () => setDialog(null)

  if (dialog?.type === 'settle-up') {
    return (
      <Suspense fallback={null}>
        <SettleUpDialog defaults={dialog.defaults} onClose={close} />
      </Suspense>
    )
  }
  if (dialog === null) return null

  const { settlement, type: decision } = dialog
  const from = settlement.from.display_name
  const amount =
    formatExactUsd(settlement.amount.amount) ?? 'an unreadable amount'
  const confirming = decision === 'confirm'
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && close()}
      title={confirming ? 'Confirm payment' : 'Reject payment'}
      description={
        confirming
          ? `Confirm that ${from} paid you ${amount}? Your balance with ${from} moves by ${amount}.`
          : `Reject ${from}'s ${amount} payment? Balances stay as they are.`
      }
      confirmLabel={confirming ? 'Confirm payment' : 'Reject payment'}
      destructive={!confirming}
      onConfirm={async () => {
        await respondSettlement.mutateAsync({
          settlementId: settlement.id,
          decision,
        })
        toast.success(
          confirming
            ? `Confirmed ${from}'s ${amount} payment.`
            : `Rejected ${from}'s ${amount} payment.`
        )
      }}
    />
  )
}
