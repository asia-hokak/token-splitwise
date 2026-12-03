import { ArrowDown, ArrowUp } from 'lucide-react'
import { cn } from '@/lib/utils'

export type MoneyValue = { amount: string; currency: 'USD' }

// Mirrors contracts/openapi.yaml `Money.amount`: response aggregates reach 10
// integer digits (int64 nano-USD), beyond the 9-digit request cap.
const MONEY_AMOUNT = /^(-?)(0|[1-9][0-9]{0,9})(?:\.([0-9]{1,9}))?$/

// String operations only: up to 9 fraction digits would round through a float.
export function formatUsd(amount: string): string | null {
  const match = MONEY_AMOUNT.exec(amount)
  if (!match) return null
  const [, minus = '', integer = '0', fraction = ''] = match

  const cents = fraction.replace(/0+$/, '').padEnd(2, '0')
  const grouped = integer.replace(/\B(?=(\d{3})+$)/g, ',')
  const isZero = integer === '0' && /^0*$/.test(fraction)

  return `${isZero ? '' : minus}$${grouped}.${cents}`
}

type MoneyProps = {
  value: MoneyValue | string
  signed?: boolean
  className?: string
}

export function Money({ value, signed = false, className }: MoneyProps) {
  const amount = typeof value === 'string' ? value : value.amount
  const formatted = formatUsd(amount)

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
