import type { components } from '@token-splitwise/sdk'
import { createDialogContext } from '@/lib/dialog-context'

type Provider = components['schemas']['Provider']
type Share = components['schemas']['Share']
type ShareRequest = components['schemas']['ShareRequest']

type LendDialog =
  | { type: 'provider-create' }
  | { type: 'provider-edit'; provider: Provider; focus?: 'credential' }
  | { type: 'provider-delete'; provider: Provider }
  | { type: 'share-create' }
  | { type: 'share-edit'; share: Share }
  | { type: 'share-revoke'; share: Share }
  | { type: 'request-accept'; request: ShareRequest }
  | { type: 'request-decline'; request: ShareRequest }
  | { type: 'request-counter'; request: ShareRequest }

export const [LendProvider, useLend] = createDialogContext<LendDialog>(
  'useLend has to be used within <LendProvider>'
)
