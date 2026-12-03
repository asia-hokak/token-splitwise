import { describe, expect, test } from 'bun:test'
import {
  type Money,
  addMoney,
  compareMoney,
  formatAmount,
  formatUsd,
  fromNano,
  negateMoney,
  parseAmount,
  toNano,
} from './money'

const usd = (amount: string): Money => ({ amount, currency: 'USD' })

describe('parseAmount / formatAmount', () => {
  test.each([
    ['0', 0n, '0'],
    ['0.004125', 4_125_000n, '0.004125'],
    ['-12.50', -12_500_000_000n, '-12.5'],
    ['1234.5', 1_234_500_000_000n, '1234.5'],
    ['0.000000001', 1n, '0.000000001'],
    ['-0', 0n, '0'],
    ['999999999.999999999', 999_999_999_999_999_999n, '999999999.999999999'],
    ['-999999999.999999999', -999_999_999_999_999_999n, '-999999999.999999999'],
  ])('%p parses to %p nano and formats as %p', (amount, nano, canonical) => {
    expect(parseAmount(amount)).toBe(nano)
    expect(formatAmount(nano)).toBe(canonical)
    expect(parseAmount(formatAmount(nano))).toBe(nano)
  })

  test.each([
    '1e3',
    '1.5e3',
    '1E-9',
    '0.1234567890',
    '01',
    '+1',
    '1.',
    '.5',
    ' 1',
    '1,000',
    'NaN',
    'Infinity',
    '',
    '-',
    '1000000000',
    '-1000000000',
    '1000000000.5',
    '0x10',
  ])('rejects %p', (amount) => {
    expect(() => parseAmount(amount)).toThrow(TypeError)
  })

  test('rejects a JS number smuggled past the type', () => {
    expect(() => parseAmount(0.1 as unknown as string)).toThrow(TypeError)
  })

  test('refuses to format a value outside the contract range', () => {
    expect(() => formatAmount(10n ** 18n)).toThrow(RangeError)
    expect(() => formatAmount(-(10n ** 18n))).toThrow(RangeError)
  })

  test('the contract range fits int64 nano-USD', () => {
    const int64Max = 2n ** 63n - 1n
    expect(parseAmount('999999999.999999999') <= int64Max).toBe(true)
    expect(parseAmount('-999999999.999999999') >= -int64Max - 1n).toBe(true)
  })
})

describe('arithmetic', () => {
  test('0.1 + 0.2 is exactly 0.3', () => {
    expect(addMoney(usd('0.1'), usd('0.2'))).toEqual(usd('0.3'))
  })

  test('keeps nano-USD precision at large magnitudes', () => {
    expect(addMoney(usd('999999998.999999999'), usd('0.000000001'))).toEqual(
      usd('999999999')
    )
    expect(addMoney(usd('999999999'), usd('0.999999999'))).toEqual(
      usd('999999999.999999999')
    )
  })

  test('sum that leaves the contract range throws instead of wrapping', () => {
    expect(() =>
      addMoney(usd('999999999.999999999'), usd('0.000000001'))
    ).toThrow(RangeError)
    expect(() =>
      addMoney(usd('-999999999.999999999'), usd('-0.000000001'))
    ).toThrow(RangeError)
  })

  test('negate', () => {
    expect(negateMoney(usd('12.5'))).toEqual(usd('-12.5'))
    expect(negateMoney(usd('-0.004125'))).toEqual(usd('0.004125'))
    expect(negateMoney(usd('0'))).toEqual(usd('0'))
  })

  test('compare orders by value, not by string', () => {
    expect(compareMoney(usd('9.5'), usd('10'))).toBe(-1)
    expect(compareMoney(usd('10.0'), usd('10'))).toBe(0)
    expect(compareMoney(usd('-1'), usd('-2'))).toBe(1)
    const sorted = [usd('10'), usd('-3'), usd('9.99')].sort(compareMoney)
    expect(sorted.map((m) => m.amount)).toEqual(['-3', '9.99', '10'])
  })

  test('rejects a non-USD currency from an untrusted payload', () => {
    const euros = { amount: '1', currency: 'EUR' } as unknown as Money
    expect(() => toNano(euros)).toThrow(TypeError)
  })

  test('fromNano builds a contract Money', () => {
    expect(fromNano(-4_125_000n)).toEqual(usd('-0.004125'))
  })
})

describe('formatUsd', () => {
  test.each([
    ['1234.5', '$1,234.50'],
    ['-12.50', '-$12.50'],
    ['0', '$0.00'],
    ['1000000', '$1,000,000.00'],
    ['0.005', '$0.01'],
    ['-0.005', '-$0.01'],
    ['0.004999999', '$0.00'],
    ['-0.004', '$0.00'],
    ['999999999.999999999', '$1,000,000,000.00'],
  ])('%p displays as %p', (amount, display) => {
    expect(formatUsd(usd(amount))).toBe(display)
  })

  test('shows sub-cent usage costs when asked', () => {
    expect(formatUsd(usd('0.004125'), { fractionDigits: 6 })).toBe('$0.004125')
    expect(formatUsd(-1n, { fractionDigits: 9 })).toBe('-$0.000000001')
  })

  test('rejects an out-of-range fractionDigits', () => {
    expect(() => formatUsd(0n, { fractionDigits: 1 })).toThrow(RangeError)
    expect(() => formatUsd(0n, { fractionDigits: 10 })).toThrow(RangeError)
  })
})
