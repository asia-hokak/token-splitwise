import { type QueryClient, queryOptions } from '@tanstack/react-query'
import { redirect } from '@tanstack/react-router'
import { unwrap } from '@token-splitwise/sdk'
import { api, isUnauthorized } from './api'

export const meQueryOptions = queryOptions({
  queryKey: ['me'],
  queryFn: () => unwrap(api.GET('/me')),
})

export async function requireSession(queryClient: QueryClient, href: string) {
  try {
    await queryClient.ensureQueryData(meQueryOptions)
  } catch (error) {
    if (isUnauthorized(error)) {
      throw redirect({ to: '/sign-in', search: { redirect: href } })
    }
    throw error
  }
}

// Asks the server directly rather than the cache: a cached user may belong to
// a session that has just ended, and a 401 here must not reach the
// session-expiry listener while the app shell is still mounted.
export async function redirectIfSignedIn(
  queryClient: QueryClient,
  target: string | undefined
) {
  const user = await unwrap(api.GET('/me')).catch(() => undefined)
  if (!user) return
  queryClient.setQueryData(meQueryOptions.queryKey, user)
  throw redirect({ href: target ?? '/', replace: true })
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
// once something decodes it (the router's decodeURI turns %5C into `\`). One
// still encoding a slash or backslash after a decode, as a double-encoded value
// would, is rejected too.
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

// The router merges this result over the raw search, so the key must always
// be returned: omitting it would let an unsafe raw value through.
export function validateAuthSearch(search: Record<string, unknown>): {
  redirect?: string
} {
  return { redirect: safeRedirect(search.redirect) }
}
