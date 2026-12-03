import { describe, expect, test } from 'bun:test'
import { shareTermsShape } from './share-terms-form'

describe('share terms USD limit', () => {
  const accepts = (value: string) =>
    shareTermsShape.usdLimit.safeParse(value).success

  test('accepts PositiveMoney amounts and an empty field', () => {
    for (const value of [
      '',
      '5',
      '12.50',
      '0.000000001',
      '999999999.999999999',
    ]) {
      expect(accepts(value)).toBe(true)
    }
  })

  test('rejects zero, negatives, 10 integer digits and excess precision', () => {
    for (const value of [
      '0',
      '0.000',
      '-5',
      '1000000000',
      '1.0000000001',
      '05',
      '1e3',
      '12.',
    ]) {
      expect(accepts(value)).toBe(false)
    }
  })
})
