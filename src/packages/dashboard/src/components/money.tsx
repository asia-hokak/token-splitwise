import { cn } from '@/lib/utils'

/** The contract's `Money`: an exact decimal string, never a float. */
export type MoneyValue = { amount: string; currency: 'USD' }

// contracts/openapi.yaml `Money.amount`: at most 9 integer and 9 fractional
// digits, so every amount fits int64 nano-USD.
const MONEY_AMOUNT = /^(-?)(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,9}))?$/

/**
 * Formats a contract amount as USD using string operations only, so no digit
 * is ever lost to float rounding. Shows at least two fraction digits and keeps
 * any significant sub-cent digits: "0.004125" -> "$0.004125",
 * "-12.5" -> "-$12.50". Returns null when the amount breaks the contract.
 */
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
  /**
   * Colour by sign and prefix positives with "+": success when positive,
   * destructive when negative. The sign keeps the state readable without
   * colour.
   */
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

  return (
    <span
      className={cn(
        'tabular-nums',
        signed && positive && 'text-success',
        signed && negative && 'text-destructive',
        className
      )}
    >
      {signed && positive ? `+${formatted}` : formatted}
    </span>
  )
}
