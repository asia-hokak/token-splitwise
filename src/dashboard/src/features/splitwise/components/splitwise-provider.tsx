import { createContext, useContext, useState } from 'react'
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
  | null

type SplitwiseContextValue = {
  dialog: SplitwiseDialog
  setDialog: (dialog: SplitwiseDialog) => void
}

const SplitwiseContext = createContext<SplitwiseContextValue | null>(null)

export function SplitwiseProvider({ children }: { children: React.ReactNode }) {
  const [dialog, setDialog] = useState<SplitwiseDialog>(null)
  return (
    <SplitwiseContext value={{ dialog, setDialog }}>
      {children}
    </SplitwiseContext>
  )
}

export function useSplitwise() {
  const context = useContext(SplitwiseContext)
  if (!context) {
    throw new Error('useSplitwise must be used within <SplitwiseProvider>')
  }
  return context
}
