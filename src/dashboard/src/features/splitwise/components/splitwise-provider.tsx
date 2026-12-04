import { createDialogContext } from '@/lib/dialog-context'
import type { Settlement, SettlementDecision } from '../queries'

export type SettleUpDefaults = {
  toUserId?: string
  // Names a payee who may be missing from the options, such as an ex-friend
  // you still have a balance with.
  toUserName?: string
  groupId?: string
  amount?: string
}

type SplitwiseDialog =
  | { type: 'settle-up'; defaults: SettleUpDefaults }
  | { type: SettlementDecision; settlement: Settlement }

export const [SplitwiseProvider, useSplitwise] =
  createDialogContext<SplitwiseDialog>(
    'useSplitwise must be used within <SplitwiseProvider>'
  )
