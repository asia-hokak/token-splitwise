import { render, screen } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { Money, formatExactUsd } from './money'

describe('formatExactUsd', () => {
  test.each([
    ['0', '$0.00'],
    ['0.0', '$0.00'],
    ['-0', '$0.00'],
    ['-0.000000000', '$0.00'],
    ['1', '$1.00'],
    ['1.1', '$1.10'],
    ['-0.5', '-$0.50'],
    ['-12.50', '-$12.50'],
    ['1234.5', '$1,234.50'],
    ['12.500000000', '$12.50'],
    ['100.10', '$100.10'],
    ['0.004125', '$0.004125'],
    ['0.000000001', '$0.000000001'],
    ['1000', '$1,000.00'],
    ['999999999.999999999', '$999,999,999.999999999'],
    ['-999999999.999999999', '-$999,999,999.999999999'],
    ['1234567890', '$1,234,567,890.00'],
    ['-9223372036.854775807', '-$9,223,372,036.854775807'],
    ['9223372036.854775807', '$9,223,372,036.854775807'],
    ['0.00036', '$0.00036'],
    ['4.99964', '$4.99964'],
  ])('%p -> %p', (amount, expected) => {
    expect(formatExactUsd(amount)).toBe(expected)
  })

  test.each([
    [''],
    ['-'],
    ['.5'],
    ['1.'],
    ['01'],
    ['-01'],
    ['+1'],
    ['--1'],
    ['1e3'],
    ['1,000'],
    [' 1'],
    ['1 '],
    ['1\n'],
    ['NaN'],
    ['Infinity'],
    ['12345678901'],
    ['-12345678901.5'],
    ['9223372036.854775808'],
    ['-9223372036.854775808'],
    ['9999999999.999999999'],
    ['1.0000000001'],
    ['$1.00'],
    ['１'],
  ])('rejects %p', (amount) => {
    expect(formatExactUsd(amount)).toBeNull()
  })
})

describe('Money', () => {
  test('renders a contract Money object with tabular figures', () => {
    render(<Money value={{ amount: '1234.5', currency: 'USD' }} />)
    const el = screen.getByText('$1,234.50')
    expect(el.className).toContain('tabular-nums')
  })

  test('renders a visible, labelled fallback for an invalid amount', () => {
    render(<Money value='12.3.4' />)
    const fallback = screen.getByRole('img', { name: 'Amount unavailable' })
    expect(fallback.textContent).toBe('—')
  })

  test('signed: positive keeps "+" in plain text with a success icon', () => {
    render(<Money value='5' signed />)
    const el = screen.getByText('+$5.00')
    expect(el.className).not.toContain('text-success')
    const icon = el.querySelector('svg')
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(icon?.getAttribute('class')).toContain('text-success')
  })

  test('signed: negative keeps "-" in plain text with a destructive icon', () => {
    render(<Money value='-0.004125' signed />)
    const el = screen.getByText('-$0.004125')
    expect(el.className).not.toContain('text-destructive')
    const icon = el.querySelector('svg')
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(icon?.getAttribute('class')).toContain('text-destructive')
  })

  test.each([
    ['-0.00036', '-$0.00036'],
    ['-4.99964', '-$4.99964'],
  ])('signed: %p keeps every sub-cent digit', (amount, expected) => {
    render(<Money value={amount} signed />)
    const el = screen.getByText(expected)
    expect(el.querySelector('svg')?.getAttribute('class')).toContain(
      'text-destructive'
    )
  })

  test('signed: zero has no sign and no icon', () => {
    render(<Money value='-0.00' signed />)
    expect(screen.getByText('$0.00').querySelector('svg') === null).toBe(true)
  })

  test('unsigned: no "+" and no icon', () => {
    render(<Money value='5' />)
    expect(screen.getByText('$5.00').querySelector('svg') === null).toBe(true)
  })
})
