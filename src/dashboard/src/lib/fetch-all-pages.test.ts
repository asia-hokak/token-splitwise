import { describe, expect, test } from 'bun:test'
import { fetchAllPages } from './fetch-all-pages'

describe('fetchAllPages', () => {
  test('follows next_cursor until it is null', async () => {
    const cursors: (string | undefined)[] = []
    const items = await fetchAllPages(async (cursor) => {
      cursors.push(cursor)
      return cursor
        ? { items: ['c'], next_cursor: null }
        : { items: ['a', 'b'], next_cursor: 'p2' }
    })
    expect(items).toEqual(['a', 'b', 'c'])
    expect(cursors).toEqual([undefined, 'p2'])
  })

  test('fails instead of truncating when the page cap is reached', async () => {
    let calls = 0
    const pending = fetchAllPages(async () => {
      calls++
      return { items: [calls], next_cursor: `p${calls}` }
    })
    await expect(pending).rejects.toThrow('This list is longer than 20 pages.')
    expect(calls).toBe(20)
  })
})
