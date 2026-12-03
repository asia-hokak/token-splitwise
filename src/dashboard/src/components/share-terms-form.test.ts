import { describe, expect, test } from 'bun:test'
import { z } from '@/lib/zod'
import {
  checkSharePeriod,
  defaultShareTermsValues,
  shareTermsShape,
} from './share-terms-form'

type Field = Exclude<keyof typeof shareTermsShape, 'models'>

const cases: [Field, string, boolean][] = [
  ['usdLimit', '', true],
  ['usdLimit', '0.000000001', true],
  ['usdLimit', '12.50', true],
  ['usdLimit', '999999999.999999999', true],
  ['usdLimit', '0', false],
  ['usdLimit', '0.000', false],
  ['usdLimit', '-5', false],
  ['usdLimit', '1000000000', false],
  ['usdLimit', '1.0000000001', false],
  ['usdLimit', '05', false],
  ['usdLimit', '1e3', false],
  ['requestLimit', '', true],
  ['requestLimit', '1', true],
  ['requestLimit', '1000000000', true],
  ['requestLimit', '0', false],
  ['requestLimit', '1000000001', false],
  ['requestLimit', '1.5', false],
  ['requestLimit', '-1', false],
  ['maxOutputTokens', '', true],
  ['maxOutputTokens', '1', true],
  ['maxOutputTokens', '1000000', true],
  ['maxOutputTokens', '0', false],
  ['maxOutputTokens', '1000001', false],
]

describe('share terms bounds', () => {
  test.each(cases)('%s %p valid: %p', (field, value, valid) => {
    expect(shareTermsShape[field].safeParse(value).success).toBe(valid)
  })

  const models = (count: number, length = 8) =>
    Array.from({ length: count }, (_, index) =>
      String(index).padStart(length, 'm')
    )

  test.each([
    [models(1), true],
    [models(100), true],
    [models(1, 128), true],
    [[], false],
    [models(101), false],
    [models(1, 129), false],
    [[''], false],
  ])('models %# valid: %p', (value, valid) => {
    expect(shareTermsShape.models.safeParse(value).success).toBe(valid)
  })
})

describe('share period dates', () => {
  const schema = z.object(shareTermsShape).superRefine(checkSharePeriod)
  const values = {
    ...defaultShareTermsValues(['m']),
    startsOn: '2099-02-01',
    endsOn: '2099-03-31',
  }
  const issuesFor = (patch: Partial<typeof values>) => {
    const result = schema.safeParse({ ...values, ...patch })
    return result.success
      ? []
      : result.error.issues.map(
          (issue) => `${issue.path.join('.')}: ${issue.message}`
        )
  }

  test('an impossible end date is a field error, not a rolled-over date', () => {
    expect(issuesFor({ endsOn: '2099-02-30' })).toEqual([
      'endsOn: End date is not a valid date.',
    ])
  })

  test('an impossible start date is a field error', () => {
    expect(issuesFor({ startsOn: '2099-13-01' })).toEqual([
      'startsOn: Start date is not a valid date.',
    ])
  })

  test('real dates, including a leap day, pass', () => {
    expect(issuesFor({ startsOn: '2096-02-29', endsOn: '2099-12-31' })).toEqual(
      []
    )
    expect(issuesFor({ startsOn: '' })).toEqual([])
  })
})
