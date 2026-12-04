import type { components } from '@token-splitwise/sdk'
import { createDialogContext } from '@/lib/dialog-context'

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

export const [BorrowProvider, useBorrow] = createDialogContext<BorrowDialog>(
  'useBorrow has to be used within <BorrowProvider>'
)
