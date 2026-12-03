// Arithmetic is bigint nano-USD only; a JS number never holds money.
import type { components } from './generated/schema'

export type Money = components['schemas']['Money']

/** Mirrors `components.schemas.Money.properties.amount.pattern` in the contract. */
const AMOUNT_PATTERN = /^-?(0|[1-9][0-9]{0,9})(\.[0-9]{1,9})?$/
/** Mirrors `components.schemas.PositiveMoney`: request amounts, capped so their sums fit int64. */
const POSITIVE_AMOUNT_PATTERN =
  /^(?!0+(\.0+)?$)(0|[1-9][0-9]{0,8})(\.[0-9]{1,9})?$/
const NANO_DIGITS = 9
const NANO_PER_USD = 10n ** BigInt(NANO_DIGITS)
/** Exclusive bound on |nano|: the server stores int64, and the contract excludes -2^63 too. */
const NANO_LIMIT = 2n ** 63n

function describe(value: unknown): string {
  return typeof value === 'string'
    ? JSON.stringify(value.slice(0, 40))
    : typeof value
}

export function parseAmount(amount: string): bigint {
  if (typeof amount !== 'string' || !AMOUNT_PATTERN.test(amount)) {
    throw new TypeError(`Invalid Money amount: ${describe(amount)}`)
  }
  const negative = amount.startsWith('-')
  const [whole = '0', fraction = ''] = (
    negative ? amount.slice(1) : amount
  ).split('.')
  const nano =
    BigInt(whole) * NANO_PER_USD + BigInt(fraction.padEnd(NANO_DIGITS, '0'))
  if (nano >= NANO_LIMIT) {
    throw new TypeError(
      `Money amount outside int64 nano-USD: ${describe(amount)}`
    )
  }
  return negative ? -nano : nano
}

export function parsePositiveAmount(amount: string): bigint {
  if (typeof amount !== 'string' || !POSITIVE_AMOUNT_PATTERN.test(amount)) {
    throw new TypeError(
      `Expected a USD amount above 0 with at most 9 integer and 9 fraction digits, got ${describe(amount)}`
    )
  }
  return parseAmount(amount)
}

/** Canonical form: no trailing fractional zeros, `"0"` for zero. */
export function formatAmount(nano: bigint): string {
  const magnitude = nano < 0n ? -nano : nano
  if (magnitude >= NANO_LIMIT) {
    throw new RangeError('Money amount is outside the int64 nano-USD range')
  }
  const whole = magnitude / NANO_PER_USD
  const fraction = (magnitude % NANO_PER_USD)
    .toString()
    .padStart(NANO_DIGITS, '0')
    .replace(/0+$/, '')
  const sign = nano < 0n ? '-' : ''
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`
}

/** Validates untrusted input despite the `Money` type. */
export function toNano(money: Money): bigint {
  if (money?.currency !== 'USD') {
    throw new TypeError(
      `Unsupported Money currency: ${describe(money?.currency)}`
    )
  }
  return parseAmount(money.amount)
}

export function fromNano(nano: bigint): Money {
  return { amount: formatAmount(nano), currency: 'USD' }
}

export function addMoney(a: Money, b: Money): Money {
  return fromNano(toNano(a) + toNano(b))
}

export function negateMoney(money: Money): Money {
  return fromNano(-toNano(money))
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  const left = toNano(a)
  const right = toNano(b)
  return left < right ? -1 : left > right ? 1 : 0
}

const groupWholeDollars = new Intl.NumberFormat('en-US', { useGrouping: true })

export interface FormatUsdOptions {
  /** Fraction digits to show, 2–9. Rounds half away from zero. Default 2 (cents). */
  fractionDigits?: number
}

/** Display only. Rounds in bigint (Intl only groups digits); a value rounding to 0 is unsigned. */
export function formatUsd(
  value: Money | bigint,
  options: FormatUsdOptions = {}
): string {
  const digits = options.fractionDigits ?? 2
  if (!Number.isInteger(digits) || digits < 2 || digits > NANO_DIGITS) {
    throw new RangeError('fractionDigits must be an integer from 2 to 9')
  }
  const nano = typeof value === 'bigint' ? value : toNano(value)
  const magnitude = nano < 0n ? -nano : nano
  const step = 10n ** BigInt(NANO_DIGITS - digits)
  let units = magnitude / step
  if ((magnitude % step) * 2n >= step) units += 1n
  const scale = 10n ** BigInt(digits)
  const whole = groupWholeDollars.format(units / scale)
  const fraction = (units % scale).toString().padStart(digits, '0')
  const sign = nano < 0n && units !== 0n ? '-' : ''
  return `${sign}$${whole}.${fraction}`
}
