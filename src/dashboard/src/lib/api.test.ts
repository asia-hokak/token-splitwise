import { mockFetch } from '@/test/fetch-mock'
import { ApiError, type components, unwrap } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import {
  NetworkError,
  api,
  apiBaseUrl,
  isUnauthorized,
  resolveApiBaseUrl,
} from './api'

const user: components['schemas']['User'] = {
  id: 'u_1',
  handle: 'alice',
  display_name: 'Alice',
  created_at: '2026-01-01T00:00:00Z',
}

describe('api client', () => {
  test('falls back to same-origin /api when VITE_API_BASE_URL is unset', () => {
    expect(apiBaseUrl).toBe('http://dashboard.test/api')
  })

  test('sends the session cookie and no Authorization header', async () => {
    const requests: Request[] = []
    const fetch = async (request: Request) => {
      requests.push(request)
      return Response.json(user)
    }

    expect(await unwrap(api.GET('/me', { fetch }))).toEqual(user)

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('http://dashboard.test/api/me')
    expect(requests[0]?.credentials).toBe('include')
    expect(requests[0]?.headers.get('Authorization')).toBeNull()
  })
})

describe('resolveApiBaseUrl', () => {
  const origin = 'http://dashboard.test'

  test('uses an absolute configured URL and drops trailing slashes', () => {
    expect(resolveApiBaseUrl('https://api.example.test/api/', origin)).toBe(
      'https://api.example.test/api'
    )
  })

  test('resolves a configured path against the page origin', () => {
    expect(resolveApiBaseUrl('/proxy/api', origin)).toBe(
      'http://dashboard.test/proxy/api'
    )
  })

  test('treats an empty value as unset', () => {
    expect(resolveApiBaseUrl('', origin)).toBe('http://dashboard.test/api')
  })
})

describe('isUnauthorized', () => {
  test('is true only for a 401 ApiError', () => {
    expect(isUnauthorized(new ApiError(401, 'unauthenticated', 'x'))).toBe(true)
    expect(isUnauthorized(new ApiError(403, 'forbidden', 'x'))).toBe(false)
    expect(isUnauthorized(new TypeError('Failed to fetch'))).toBe(false)
  })
})

describe('network failures', () => {
  const failure = () => unwrap(api.GET('/me')).catch((error: unknown) => error)

  test('a fetch that got no response rejects with a NetworkError', async () => {
    const cause = new TypeError('Failed to fetch')
    mockFetch(() => {
      throw cause
    })

    const error = await failure()

    expect(error instanceof NetworkError).toBe(true)
    expect(error instanceof NetworkError && error.cause === cause).toBe(true)
  })

  test('an abort passes through unchanged', async () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError')
    mockFetch(() => {
      throw abort
    })

    expect((await failure()) === abort).toBe(true)
  })
})
