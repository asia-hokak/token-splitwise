import { describe, expect, test } from 'bun:test'
import { formatDate } from './date-time'

describe('formatDate', () => {
  test('formats a timestamp as a medium date', () => {
    expect(formatDate('2026-03-05T12:00:00Z')).toBe(
      new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(
        new Date('2026-03-05T12:00:00Z')
      )
    )
  })

  test('shows a dash instead of "Invalid Date"', () => {
    expect(formatDate('not a date')).toBe('—')
  })
})
