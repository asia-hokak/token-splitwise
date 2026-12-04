import { describe, expect, test } from 'bun:test'
import { authHref, safeRedirect } from './session'

describe('safeRedirect', () => {
  test.each([
    ['//evil.example/path'],
    ['/\\evil.example'],
    ['/\t/evil.example'],
    ['/.//evil.example'],
    ['/a/..//evil.example'],
    ['https://evil.example/'],
    ['javascript:alert(1)'],
    ['lend'],
    [''],
    ['/%2F%2Fevil.example'],
    ['/%2f%2fevil.example'],
    ['/%5Cevil.example'],
    ['/%5cevil.example'],
    ['/%252F%252Fevil.example'],
    ['/%255Cevil.example'],
    ['/lend/%E0%A4%A'],
  ])('rejects %p', (value) => {
    expect(safeRedirect(value)).toBeUndefined()
  })

  test('rejects non-strings', () => {
    expect(safeRedirect(42)).toBeUndefined()
    expect(safeRedirect(undefined)).toBeUndefined()
  })

  test('keeps an in-app path with its query and hash', () => {
    expect(safeRedirect('/lend?tab=active#top')).toBe('/lend?tab=active#top')
  })

  test('keeps in-app paths with an encoded segment or query', () => {
    expect(safeRedirect('/lend?tab=shares')).toBe('/lend?tab=shares')
    expect(safeRedirect('/groups/abc%20def')).toBe('/groups/abc%20def')
    expect(safeRedirect('/borrow?q=a%2Fb')).toBe('/borrow?q=a%2Fb')
  })
})

test('the sign-in link carries the page to return to', () => {
  expect(authHref('/sign-up', undefined)).toBe('/sign-up')
  expect(authHref('/sign-in', '/settings?tab=friends')).toBe(
    '/sign-in?redirect=%2Fsettings%3Ftab%3Dfriends'
  )
})
