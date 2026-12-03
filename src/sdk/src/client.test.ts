import { describe, expect, test } from 'bun:test'
import {
  ApiError,
  type ClientAuth,
  createClient,
  parseRetryAfter,
  unwrap,
} from './client'
import type { components } from './generated/schema'
import { useRedirectServers, useSpecRequest } from './test-support'

useSpecRequest()

const BASE_URL = 'http://api.test/api'
// Synthetic placeholder, not a credential.
const SESSION = 'test-session-placeholder'
const BEARER: ClientAuth = { type: 'bearer', getToken: () => SESSION }
const COOKIE: ClientAuth = { type: 'cookie' }

const user: components['schemas']['User'] = {
  id: 'u_1',
  handle: 'alice',
  display_name: 'Alice',
  created_at: '2026-01-01T00:00:00Z',
}

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function mockFetch(respond: (request: Request) => Response) {
  const requests: Request[] = []
  const fetch = (async (input: Request) => {
    requests.push(input)
    return respond(input)
  }) as unknown as typeof globalThis.fetch
  return { fetch, requests }
}

describe('bearer auth', () => {
  test('sends Authorization: Bearer from getToken and omits cookies', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: BEARER,
      fetch: mock.fetch,
    })

    const me: components['schemas']['User'] = await unwrap(api.GET('/me'))

    expect(me).toEqual(user)
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]?.url).toBe('http://api.test/api/me')
    expect(mock.requests[0]?.headers.get('Authorization')).toBe(
      `Bearer ${SESSION}`
    )
    expect(mock.requests[0]?.credentials).toBe('omit')
  })

  test('awaits an async getToken', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: { type: 'bearer', getToken: async () => SESSION },
      fetch: mock.fetch,
    })
    await unwrap(api.GET('/me'))
    expect(mock.requests[0]?.headers.get('Authorization')).toBe(
      `Bearer ${SESSION}`
    )
  })

  test('omits the header when there is no token', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: { type: 'bearer', getToken: () => null },
      fetch: mock.fetch,
    })
    await unwrap(api.GET('/me'))
    expect(mock.requests[0]?.headers.has('Authorization')).toBe(false)
  })

  test('never sends the token to a per-request baseUrl on another origin', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: BEARER,
      fetch: mock.fetch,
    })
    await unwrap(api.GET('/me', { baseUrl: 'http://elsewhere.test' }))
    expect(mock.requests[0]?.url).toBe('http://elsewhere.test/me')
    expect(mock.requests[0]?.headers.has('Authorization')).toBe(false)
    expect(mock.requests[0]?.credentials).toBe('omit')
  })

  test('keeps the request body and caller headers', async () => {
    const mock = mockFetch(() => json(201, {}))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: BEARER,
      fetch: mock.fetch,
    })
    const body = {
      to_user_id: 'u_2',
      amount: { amount: '2', currency: 'USD' as const },
    }
    await api.POST('/settlements', {
      params: { header: { 'Idempotency-Key': 'settle-0002' } },
      body,
    })
    expect(mock.requests[0]?.headers.get('Idempotency-Key')).toBe('settle-0002')
    expect(await mock.requests[0]?.json()).toEqual(body)
  })
})

describe('bearer redirects', () => {
  const servers = useRedirectServers()

  test.each([
    ['the global fetch', undefined],
    [
      'a plain fetch function',
      ((request: Request) => fetch(request)) as unknown as typeof fetch,
    ],
  ])('are refused with %s, so nothing reaches the target', async (_, fetch) => {
    servers.seen.redirector.length = 0
    const api = createClient({
      baseUrl: servers.baseUrl(),
      auth: BEARER,
      ...(fetch ? { fetch } : {}),
    })

    await expect(api.GET('/me')).rejects.toThrow(TypeError)

    expect(servers.seen.redirector).toEqual([`Bearer ${SESSION}`])
    expect(servers.seen.target).toEqual([])
  })
})

describe('cookie auth', () => {
  test('includes credentials and sends no Authorization header', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: COOKIE,
      fetch: mock.fetch,
    })
    await unwrap(api.GET('/me'))
    expect(mock.requests[0]?.credentials).toBe('include')
    expect(mock.requests[0]?.headers.has('Authorization')).toBe(false)
  })

  test('omits credentials for a per-request baseUrl on another origin', async () => {
    const mock = mockFetch(() => json(200, user))
    const api = createClient({
      baseUrl: BASE_URL,
      auth: COOKIE,
      fetch: mock.fetch,
    })
    await unwrap(api.GET('/me', { baseUrl: 'http://elsewhere.test' }))
    expect(mock.requests[0]?.credentials).toBe('omit')
  })

  test('cannot be combined with a token source', () => {
    // @ts-expect-error cookie auth takes no getToken; `bun run typecheck` fails if it compiles.
    const mixed: ClientAuth = { type: 'cookie', getToken: () => SESSION }
    expect(mixed.type).toBe('cookie')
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
      retryAfterSeconds: undefined,
    })
    expect(mock.requests[0]?.headers.get('Idempotency-Key')).toBe('settle-0001')
  })

  test('does not echo a non-envelope body into the message', async () => {
    const mock = mockFetch(
      () => new Response('<html>upstream stack trace</html>', { status: 502 })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    const failure = await unwrap(api.GET('/balances')).catch(
      (error: unknown) => error
    )
    expect(failure).toMatchObject({ status: 502, code: 'http_502', fields: {} })
    expect((failure as ApiError).message).not.toContain('stack trace')
  })

  test('maps an empty-body 401 (openapi-fetch reports it as error: undefined)', async () => {
    const mock = mockFetch(
      () =>
        new Response(null, { status: 401, headers: { 'Content-Length': '0' } })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    const failure = await unwrap(api.GET('/me')).catch(
      (error: unknown) => error
    )
    expect(failure).toMatchObject({ status: 401, code: 'http_401' })
  })

  test('passes a 429 Retry-After through unwrap', async () => {
    const mock = mockFetch(() =>
      json(
        429,
        { error: { code: 'rate_limited', message: 'Slow down.' } },
        { 'Retry-After': '30' }
      )
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    const failure = await unwrap(api.GET('/me')).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 30,
    })
  })

  test('leaves retryAfterSeconds undefined for an invalid Retry-After', async () => {
    const mock = mockFetch(
      () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    const failure = await unwrap(api.GET('/me')).catch(
      (error: unknown) => error
    )
    expect(failure).toMatchObject({ status: 429, code: 'http_429' })
    expect((failure as ApiError).retryAfterSeconds).toBeUndefined()
  })

  test('a failed POST is not retried', async () => {
    const mock = mockFetch(() =>
      json(503, { error: { code: 'unavailable', message: 'Try later.' } })
    )
    const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
    await expect(
      unwrap(
        api.POST('/auth/login', {
          body: { handle: 'alice', password: 'placeholder' },
        })
      )
    ).rejects.toBeInstanceOf(ApiError)
    expect(mock.requests).toHaveLength(1)
  })
})

describe('parseRetryAfter', () => {
  test.each([
    ['1', 1],
    ['120', 120],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('accepts %p', (header, seconds) => {
    expect(parseRetryAfter(header)).toBe(seconds)
  })

  test.each([
    null,
    '',
    '0',
    '-1',
    '01',
    '1.5',
    ' 5',
    '5s',
    'abc',
    '1e3',
    '9007199254740992',
    'Wed, 21 Oct 2026 07:28:00 GMT',
  ])('rejects %p', (header) => {
    expect(parseRetryAfter(header)).toBeUndefined()
  })
})

test('unwrap resolves 204 No Content to undefined', async () => {
  const mock = mockFetch(() => new Response(null, { status: 204 }))
  const api = createClient({ baseUrl: BASE_URL, fetch: mock.fetch })
  const nothing: undefined = await unwrap(api.POST('/auth/logout'))
  expect(nothing).toBeUndefined()
})
