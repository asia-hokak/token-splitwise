import { describe, expect, test } from 'bun:test'
import { usd } from './format'

describe('usd', () => {
  test.each([
    ['4.99964', '$4.99964'],
    ['0.00036', '$0.00036'],
    ['5', '$5.00'],
    ['1e3', 'an unknown amount'],
  ])('shows %p as %p', (amount, shown) => {
    expect(usd({ amount, currency: 'USD' })).toBe(shown)
  })
})
