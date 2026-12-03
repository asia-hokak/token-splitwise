import {
  type Money,
  type components,
  formatAmount,
  formatUsd,
  fromNano,
  parsePositiveAmount,
  toNano,
} from '@token-splitwise/sdk'
import type { SelectOption, Ui } from './tui'

type Model = components['schemas']['Model']

const MODELS_SHOWN = 3

// Names and messages are written by other users: control, format (bidi, zero-width) and lone
// surrogate characters could move the cursor, restyle or reorder the text around them.
export function plain(
  text: string | undefined,
  fallback = '',
  maxChars = 200
): string {
  if (typeof text !== 'string') return fallback
  const chars = Array.from(
    text
      .replace(/[\p{Cf}\p{Cs}]/gu, '')
      .replace(/[\p{Cc}\s]+/gu, ' ')
      .trim()
  )
  if (chars.length === 0) return fallback
  return chars.length <= maxChars
    ? chars.join('')
    : `${chars.slice(0, maxChars - 1).join('')}…`
}

export function modelSummary(models: readonly Model[]): string {
  const names = models.map((model) =>
    plain(model.display_name, plain(model.id))
  )
  if (names.length === 0) return 'no models listed'
  const hidden = names.length - MODELS_SHOWN
  const shown = names.slice(0, MODELS_SHOWN).join(', ')
  return hidden > 0 ? `${shown} +${hidden} more` : shown
}

export async function selectWide<Value>(
  ui: Ui,
  options: {
    readonly title: string
    readonly placeholder?: string
    readonly options: readonly SelectOption<Value>[]
  },
  size: 'large' | 'xlarge' = 'large'
): Promise<Value | undefined> {
  const picked = ui.dialog.select(options)
  // select opens its dialog synchronously; the default size truncates descriptions.
  ui.dialog.set({ size })
  return picked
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

export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}
