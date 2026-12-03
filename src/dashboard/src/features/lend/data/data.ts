import type { components } from '@token-splitwise/sdk'
import type { ShareAction } from '../api'

type ProviderVisibility = components['schemas']['ProviderVisibility']
type ApprovalMode = components['schemas']['ApprovalMode']
type ShareStatus = components['schemas']['ShareStatus']

export const visibilityLabels: Record<ProviderVisibility, string> = {
  private: 'Only me',
  friends: 'Friends',
  groups: 'Selected groups',
}

export const approvalModeLabels: Record<ApprovalMode, string> = {
  auto: 'Automatic',
  ask: 'On request',
}

export const shareStatusOptions: ShareStatus[] = [
  'scheduled',
  'active',
  'paused',
  'exhausted',
  'expired',
  'revoked',
]

export function stateActions(status: ShareStatus): ShareAction[] {
  switch (status) {
    case 'scheduled':
    case 'active':
      return ['pause', 'revoke']
    case 'exhausted':
      return ['revoke']
    case 'paused':
      return ['resume', 'revoke']
    case 'expired':
    case 'revoked':
      return []
  }
}

export function canEditShare(status: ShareStatus) {
  return status !== 'revoked' && status !== 'expired'
}
