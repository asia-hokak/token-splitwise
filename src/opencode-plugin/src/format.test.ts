import { describe, expect, test } from 'bun:test'
import { count, plain, usd } from './format'

describe('plain', () => {
  test('keeps an emoji at the cut point whole', () => {
    const text = `${'x'.repeat(198)}\u{1f600}${'y'.repeat(10)}`

    expect(plain(text)).toBe(`${'x'.repeat(198)}\u{1f600}…`)
    expect(plain('ab\u{1f600}c', '', 3)).toBe('ab…')
  })

  test('removes lone surrogates', () => {
    expect(plain('a\ud83db\ude00c')).toBe('abc')
  })

  test('removes bidi and zero-width characters', () => {
    expect(plain('\u202eevil\u200b\u2066name\ufeff')).toBe('evilname')
  })

  test('neutralises escape sequences', () => {
    const shown = plain('\u001b[2J\u001b]0;pwned\u0007Eve')

    expect(shown).not.toContain('\u001b')
    expect(shown).not.toContain('\u0007')
    expect(shown).toBe('[2J ]0;pwned Eve')
  })

  test('collapses whitespace and control runs into one space', () => {
    expect(plain('  a \r\n\t b\u0000\u0000c  ')).toBe('a b c')
  })

  test('returns the fallback for missing or empty text', () => {
    expect(plain(undefined, 'someone')).toBe('someone')
    expect(plain(' \u200b\n\u202e ', 'someone')).toBe('someone')
  })
})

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

describe('count', () => {
  test('uses the singular for one', () => {
    expect(count(1, 'model')).toBe('1 model')
    expect(count(2, 'model')).toBe('2 models')
  })
})
