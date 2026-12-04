import type { components } from '@token-splitwise/sdk'

type ProviderKind = components['schemas']['ProviderKind']
type ProviderVisibility = components['schemas']['ProviderVisibility']
type ApprovalMode = components['schemas']['ApprovalMode']
type ShareStatus = components['schemas']['ShareStatus']
export type ShareAction = 'pause' | 'resume' | 'revoke'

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

// Subscription kinds are shared from OpenCode's /lend, never added here.
export const payPerUseKinds = [
  'anthropic',
  'openai',
  'openai_compatible',
] as const satisfies readonly ProviderKind[]

export type PayPerUseKind = (typeof payPerUseKinds)[number]

export function isPayPerUse(kind: ProviderKind): kind is PayPerUseKind {
  return (payPerUseKinds as readonly ProviderKind[]).includes(kind)
}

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
