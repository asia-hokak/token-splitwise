import { type components, unwrap } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { api } from '@/lib/api'
import { mockFetch } from './fetch-mock'

const user: components['schemas']['User'] = {
  id: 'u_1',
  handle: 'alice',
  display_name: 'Alice',
  created_at: '2026-01-01T00:00:00Z',
}

describe('fetch mock', () => {
  test('routes SDK requests to the handler', async () => {
    const seen: string[] = []
    mockFetch((request) => {
      seen.push(`${request.method} ${request.url}`)
      return Response.json(user)
    })

    expect(await unwrap(api.GET('/me'))).toEqual(user)
    expect(seen).toEqual(['GET http://dashboard.test/api/me'])
  })

  test('resets the handler between tests, so an unmocked request rejects', async () => {
    await expect(unwrap(api.GET('/me'))).rejects.toThrow(
      'Unmocked request: GET http://dashboard.test/api/me'
    )
  })
})
