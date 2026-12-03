export type Handler = (request: Request) => Response | Promise<Response>

let handler: Handler | null = null

export function mockFetch(next: Handler) {
  handler = next
}

// Answers each request from a "METHOD /path" table; an unlisted one fails the
// test. onRequest sees every request first, e.g. to record it.
export function serveRoutes(
  routes: Record<string, Handler>,
  onRequest?: (request: Request) => void | Promise<void>
) {
  mockFetch(async (request) => {
    await onRequest?.(request)
    const { pathname } = new URL(request.url)
    const route = routes[`${request.method} ${pathname}`]
    if (!route) throw new Error(`No route for ${request.method} ${pathname}`)
    return route(request)
  })
}

export function resetFetchMock() {
  handler = null
}

// openapi-fetch captures `fetch` at createClient time, so tests swap the
// handler behind a stable function instead of replacing globalThis.fetch.
export function installFetchMock() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (!handler) {
      throw new Error(`Unmocked request: ${request.method} ${request.url}`)
    }
    return handler(request)
  }) as typeof fetch
}
