import {
  type Money as MoneyValue,
  formatUsd,
  toNano,
} from '@token-splitwise/sdk'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { cn } from '@/lib/utils'

// Exact display: every fraction digit, at least 2, never rounded. Null when
// the SDK rejects the amount.
export function formatExactUsd(amount: string): string | null {
  try {
    const nano = toNano({ amount, currency: 'USD' })
    return formatUsd(nano, { fractionDigits: 'exact' })
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null
    throw error
  }
}

// Null when the SDK rejects the amount.
export function signOf(money: MoneyValue): -1 | 0 | 1 | null {
  try {
    const nano = toNano(money)
    return nano < 0n ? -1 : nano > 0n ? 1 : 0
  } catch {
    return null
  }
}

type MoneyProps = {
  value: MoneyValue | string
  signed?: boolean
  className?: string
}

export function Money({ value, signed = false, className }: MoneyProps) {
  const amount = typeof value === 'string' ? value : value.amount
  const formatted = formatExactUsd(amount)

  if (formatted === null) {
    return (
      <span
        role='img'
        aria-label='Amount unavailable'
        className={cn('text-muted-foreground', className)}
      >
        —
      </span>
    )
  }

  const negative = formatted.startsWith('-')
  const positive = !negative && formatted !== '$0.00'

  if (!signed || (!positive && !negative)) {
    return <span className={cn('tabular-nums', className)}>{formatted}</span>
  }

  // The tone sits on an icon and the sign carries the meaning, so colour is
  // never the only signal (mono has no hue at all).
  const Icon = positive ? ArrowUp : ArrowDown
  return (
    <span
      className={cn('inline-flex items-center gap-1 tabular-nums', className)}
    >
      <Icon
        aria-hidden
        className={cn(
          'size-3.5 shrink-0',
          positive ? 'text-success' : 'text-destructive'
        )}
      />
      {positive ? `+${formatted}` : formatted}
    </span>
  )
}
