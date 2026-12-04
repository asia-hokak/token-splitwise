import {
  type Money,
  type components,
  formatUsd as formatNanoUsd,
  toNano,
} from '@token-splitwise/sdk'

type ShareTerms = components['schemas']['ShareTerms']

function usd(amount: string, fractionDigits: 2 | 'exact'): string | null {
  try {
    return formatNanoUsd(toNano({ amount, currency: 'USD' }), {
      fractionDigits,
    })
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null
    throw error
  }
}

// Default display: rounded to cents. Null when the SDK rejects the amount.
export function formatUsd(amount: string): string | null {
  return usd(amount, 2)
}

// Exact display: every fraction digit, at least 2, never rounded. Null when
// the SDK rejects the amount.
export function formatExactUsd(amount: string): string | null {
  return usd(amount, 'exact')
}

// Null when the SDK rejects the amount.
export function signOf(money: Money): -1 | 0 | 1 | null {
  try {
    const nano = toNano(money)
    return nano < 0n ? -1 : nano > 0n ? 1 : 0
  } catch {
    return null
  }
}

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

export function isValidTimestamp(timestamp: string) {
  return !Number.isNaN(new Date(timestamp).getTime())
}

// A dash instead of "Invalid Date".
export function formatDate(timestamp: string) {
  return isValidTimestamp(timestamp)
    ? dateFormat.format(new Date(timestamp))
    : '—'
}

export function formatDateTime(timestamp: string) {
  return isValidTimestamp(timestamp)
    ? dateTimeFormat.format(new Date(timestamp))
    : '—'
}

const count = new Intl.NumberFormat()
const compactCount = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
})

// Request and token counts, grouped: "12,345".
export function formatCount(value: number) {
  return count.format(value)
}

// "1 request", "12,345 requests".
export function formatCountOf(value: number, noun: string) {
  return `${formatCount(value)} ${value === 1 ? noun : `${noun}s`}`
}

// Ledger token counts: "12.3K". Keep the exact count available beside it.
export function formatCompactCount(value: number) {
  return compactCount.format(value)
}

export function formatPeriod(terms: Pick<ShareTerms, 'starts_at' | 'ends_at'>) {
  const end = formatDate(terms.ends_at)
  return terms.starts_at
    ? `${formatDate(terms.starts_at)} – ${end}`
    : `Until ${end}`
}

export const providerKindLabels: Record<
  components['schemas']['ProviderKind'],
  string
> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openai_compatible: 'OpenAI-compatible',
  github_copilot: 'GitHub Copilot',
  chatgpt_codex: 'ChatGPT (Codex)',
  opencode_go: 'OpenCode Go',
}

// The server answers 400 to an output cap on this kind.
export function blocksOutputCap(
  kind: components['schemas']['ProviderKind'] | undefined
) {
  return kind === 'chatgpt_codex'
}

// For someone else's text inside a string, where <bdi> can't go (attributes,
// toasts, option labels): U+2068 FIRST STRONG ISOLATE and U+2069 POP
// DIRECTIONAL ISOLATE keep a bidi override in it from reordering our text.
export function isolate(text: string) {
  return `\u2068${text}\u2069`
}
