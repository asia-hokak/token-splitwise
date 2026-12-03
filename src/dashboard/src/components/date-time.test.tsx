import { render } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { DateOnly, formatDate } from './date-time'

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

describe('DateOnly', () => {
  test('renders a machine-readable time element', () => {
    const value = '2026-03-05T12:00:00Z'
    const { container } = render(<DateOnly value={value} />)
    const time = container.querySelector('time')
    expect(time?.getAttribute('dateTime')).toBe(value)
    expect(time?.textContent).toBe(formatDate(value))
  })

  test('renders a dash without a time element for a bad timestamp', () => {
    const { container } = render(<DateOnly value='not a date' />)
    expect(container.querySelector('time') === null).toBe(true)
    expect(container.textContent).toBe('—')
  })
})
