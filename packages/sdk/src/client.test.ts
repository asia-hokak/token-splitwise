import { describe, expect, test } from 'bun:test'

import { ApiError, createClient, unwrap } from './client'
import type { components } from './generated/schema'

const BASE_URL = 'http://api.test'
// Synthetic placeholder, not a credential.
const SESSION = 'test-session-placeholder'

const user: components['schemas']['User'] = {
  id: 'u_1',
  handle: 'alice',
  display_name: 'Alice',
  created_at: '2026-01-01T00:00:00Z',
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** A fetch stand-in that records every Request and answers from `respond`. */
function mockFetch(respond: (request: Request) => Response) {
  const requests: Request[] = []
  const fetch = (async (input: Request) => {
    requests.push(input)
    return respond(input)
  }) as unknown as typeof globalThis.fetch
  return { fetch, requests }
}

describe('auth header', () => {
  test('sends Authorization: Bearer from getToken', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({ baseUrl: BASE_URL, getToken: () => SESSION, fetch: mock.fetch })

    const me: components['schemas']['User'] = await unwrap(api.GET('/me'))

    expect(me).toEqual(user)
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]?.url).toBe(`${BASE_URL}/me`)
    expect(mock.requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
  })

  test('awaits an async getToken', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      getToken: async () => SESSION,
      fetch: mock.fetch,
    })
    await unwrap(api.GET('/me'))
    expect(mock.requests[0]?.headers.get('Authorization')).toBe(`Bearer ${SESSION}`)
  })

  test('omits the header when there is no token', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({ baseUrl: BASE_URL, getToken: () => null, fetch: mock.fetch })
    await unwrap(api.GET('/me'))
    expect(mock.requests[0]?.headers.has('Authorization')).toBe(false)
  })

  test('never sends the token to a per-request baseUrl on another origin', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({ baseUrl: BASE_URL, getToken: () => SESSION, fetch: mock.fetch })
    await unwrap(api.GET('/me', { baseUrl: 'http://elsewhere.test' }))
    expect(mock.requests[0]?.url).toBe('http://elsewhere.test/me')
    expect(mock.requests[0]?.headers.has('Authorization')).toBe(false)
  })
})

describe('ApiError mapping', () => {
  test('carries code, message and fields from the contract error envelope', async () => {
    const mock = mockFetch(() =>
      json(400, {
        error: {
          code: 'validation_failed',
          message: 'Some fields are invalid.',
          fields: { amount: 'must be a decimal string', ignored: 42 },
        },
      })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })

    const failure = await unwrap(
      api.POST('/settlements', {
        params: { header: { 'Idempotency-Key': 'settle-0001' } },
        body: { to_user_id: 'u_2', amount: { amount: '1.5', currency: 'USD' } },
      })
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({
      name: 'ApiError',
      status: 400,
      code: 'validation_failed',
      message: 'Some fields are invalid.',
      fields: { amount: 'must be a decimal string' },
    })
    expect(mock.requests[0]?.headers.get('Idempotency-Key')).toBe('settle-0001')
  })

  test('does not echo a non-envelope body into the message', async () => {
    const mock = mockFetch(
      () => new Response('<html>upstream stack trace</html>', { status: 502 })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    const failure = await unwrap(api.GET('/balances')).catch((error: unknown) => error)
    expect(failure).toMatchObject({ status: 502, code: 'http_502', fields: {} })
    expect((failure as ApiError).message).not.toContain('stack trace')
  })

  test('maps an empty-body 401 (openapi-fetch reports it as error: undefined)', async () => {
    const mock = mockFetch(
      () => new Response(null, { status: 401, headers: { 'Content-Length': '0' } })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    const failure = await unwrap(api.GET('/me')).catch((error: unknown) => error)
    expect(failure).toMatchObject({ status: 401, code: 'http_401' })
  })

  test('a failed POST is not retried', async () => {
    const mock = mockFetch(() =>
      json(503, { error: { code: 'unavailable', message: 'Try later.' } })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    await expect(
      unwrap(api.POST('/auth/login', { body: { handle: 'alice', password: 'placeholder' } }))
    ).rejects.toBeInstanceOf(ApiError)
    expect(mock.requests).toHaveLength(1)
  })
})

test('unwrap resolves 204 No Content to undefined', async () => {
  const mock = mockFetch(() => new Response(null, { status: 204 }))
  const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
  const nothing: undefined = await unwrap(api.POST('/auth/logout'))
  expect(nothing).toBeUndefined()
})
