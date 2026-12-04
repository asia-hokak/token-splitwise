import { queryOptions } from '@tanstack/solid-query'
import { unwrap } from '@token-splitwise/sdk'
import { api } from './api'

export const meQueryOptions = queryOptions({
  queryKey: ['me'],
  queryFn: () => unwrap(api.GET('/me')),
})

// Asks the server directly rather than the cache: a cached user may belong to
// a session that has just ended, and a 401 here must not reach the
// session-expiry listener while the app shell is still mounted.
export function currentUser() {
  return unwrap(api.GET('/me')).catch(() => undefined)
}

export function authHref(
  page: '/sign-in' | '/sign-up',
  redirect: string | undefined
) {
  return redirect ? `${page}?${new URLSearchParams({ redirect })}` : page
}

// Only same-origin, in-app paths. URL parsing normalises tabs, backslashes and
// dot segments the way browsers do, so `/\host` and `/.//host` are caught too.
export function safeRedirect(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/')) return undefined
  const origin = window.location.origin
  let url: URL
  try {
    url = new URL(value, origin)
  } catch {
    return undefined
  }
  const path = url.pathname + url.search + url.hash
  if (url.origin !== origin || path.startsWith('//')) return undefined
  if (!isPlainPathname(url.pathname)) return undefined
  return path
}

// A pathname that decodes to `//host` or holds a backslash could leave the app
// once something decodes it. One still encoding a slash or backslash after a
// decode, as a double-encoded value would, is rejected too.
function isPlainPathname(pathname: string) {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return false
  }
  return (
    !decoded.startsWith('//') &&
    !decoded.includes('\\') &&
    !/%(?:2f|5c)/i.test(decoded)
  )
}
