import {
  type Money,
  formatAmount,
  formatUsd,
  fromNano,
  parsePositiveAmount,
  toNano,
} from '@token-splitwise/sdk'

// Names and messages are written by other users: control and format (bidi, zero-width)
// characters could restyle the terminal or spoof the text around them.
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu
const MAX_TEXT_LENGTH = 200

export function plain(text: string | undefined, fallback = ''): string {
  if (typeof text !== 'string') return fallback
  const cleaned = text.replace(UNSAFE_CHARACTERS, ' ').trim()
  if (cleaned === '') return fallback
  return cleaned.length > MAX_TEXT_LENGTH
    ? `${cleaned.slice(0, MAX_TEXT_LENGTH - 1)}…`
    : cleaned
}

// Usage costs are often fractions of a cent: rounding to cents would show real debts as $0.00.
export function usd(value: Money | bigint): string {
  try {
    const nano = typeof value === 'bigint' ? value : toNano(value)
    const fraction = formatAmount(nano).split('.')[1] ?? ''
    return formatUsd(nano, { fractionDigits: Math.max(2, fraction.length) })
  } catch {
    return 'an unknown amount'
  }
}

export function day(timestamp: string): string | undefined {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return undefined
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/** The one check for typed request amounts: "5", "12.50" or "$12.50", as PositiveMoney. */
export function parseUsd(text: string): Money | undefined {
  try {
    return fromNano(parsePositiveAmount(text.trim().replace(/^\$/, '')))
  } catch {
    return undefined
  }
}
