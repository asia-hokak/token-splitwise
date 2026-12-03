import { createContext, useContext, useState } from 'react'
import type { components } from '@token-splitwise/sdk'

type Borrowable = components['schemas']['Borrowable']
type ShareRequest = components['schemas']['ShareRequest']

type BorrowDialog =
  | { type: 'ask'; borrowable: Borrowable }
  | { type: 'use'; borrowable: Borrowable }
  | {
      type: 'accept-counter' | 'decline-counter'
      request: ShareRequest
      providerName: string
    }
  | null

type BorrowContextType = {
  dialog: BorrowDialog
  setDialog: (dialog: BorrowDialog) => void
}

const BorrowContext = createContext<BorrowContextType | null>(null)

export function BorrowProvider({ children }: { children: React.ReactNode }) {
  const [dialog, setDialog] = useState<BorrowDialog>(null)
  return <BorrowContext value={{ dialog, setDialog }}>{children}</BorrowContext>
}

export function useBorrow() {
  const context = useContext(BorrowContext)
  if (!context)
    throw new Error('useBorrow has to be used within <BorrowProvider>')
  return context
}
