import { createContext, useContext, useState } from 'react'
import type { components } from '@token-splitwise/sdk'

type Provider = components['schemas']['Provider']
type Share = components['schemas']['Share']
type ShareRequest = components['schemas']['ShareRequest']

export type LendDialog =
  | { type: 'provider-create' }
  | { type: 'provider-edit'; provider: Provider; focus?: 'credential' }
  | { type: 'provider-delete'; provider: Provider }
  | { type: 'share-create' }
  | { type: 'share-edit'; share: Share }
  | { type: 'share-revoke'; share: Share }
  | { type: 'request-accept'; request: ShareRequest }
  | { type: 'request-decline'; request: ShareRequest }
  | { type: 'request-counter'; request: ShareRequest }
  | null

type LendContextType = {
  dialog: LendDialog
  setDialog: (dialog: LendDialog) => void
}

const LendContext = createContext<LendContextType | null>(null)

export function LendProvider({ children }: { children: React.ReactNode }) {
  const [dialog, setDialog] = useState<LendDialog>(null)
  return <LendContext value={{ dialog, setDialog }}>{children}</LendContext>
}

export function useLend() {
  const context = useContext(LendContext)
  if (!context) throw new Error('useLend has to be used within <LendProvider>')
  return context
}
