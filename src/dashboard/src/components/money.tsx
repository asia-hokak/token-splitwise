import { formatUsd, toNano } from '@token-splitwise/sdk'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { cn } from '@/lib/utils'

type MoneyValue = { amount: string; currency: 'USD' }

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

  // Latte's success and destructive tokens fall below 4.5:1 as text, so the
  // tone sits on an icon and the sign in the text carries the meaning.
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
