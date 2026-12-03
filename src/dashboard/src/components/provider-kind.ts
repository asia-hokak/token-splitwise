import type { components } from '@token-splitwise/sdk'

export const providerKindLabels: Record<
  components['schemas']['ProviderKind'],
  string
> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openai_compatible: 'OpenAI-compatible',
}
