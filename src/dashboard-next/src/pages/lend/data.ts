import type { components } from '@token-splitwise/sdk'
import { providerKindLabels } from '@/lib/format'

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

// contract 8ee04cae: switch to the real ProviderKind union once it lands.
export function isSubscriptionKind(kind: string) {
  return !(payPerUseKinds as readonly string[]).includes(kind)
}

// contract 8ee04cae: the server answers 400 to an output cap on this kind.
export function blocksOutputCap(kind: string) {
  return kind === 'chatgpt_codex'
}

// contract 8ee04cae: lib/format.ts gains the subscription labels.
export function kindLabel(kind: string) {
  return providerKindLabels[kind as ProviderKind] ?? kind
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
