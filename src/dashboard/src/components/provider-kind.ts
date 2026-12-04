import type { components } from '@token-splitwise/sdk'

type ProviderKind = components['schemas']['ProviderKind']

export const providerKindLabels: Record<ProviderKind, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openai_compatible: 'OpenAI-compatible',
  github_copilot: 'GitHub Copilot',
  chatgpt_codex: 'ChatGPT (Codex)',
  opencode_go: 'OpenCode Go',
}

// Subscription kinds are shared from OpenCode's /lend, never added here.
export const payPerUseKinds = [
  'anthropic',
  'openai',
  'openai_compatible',
] as const satisfies readonly ProviderKind[]

type PayPerUseKind = (typeof payPerUseKinds)[number]

export function isPayPerUse(kind: ProviderKind): kind is PayPerUseKind {
  return (payPerUseKinds as readonly ProviderKind[]).includes(kind)
}
