type FetchHandler = (request: Request) => Response | Promise<Response>

let handler: FetchHandler | null = null

export function mockFetch(next: FetchHandler) {
  handler = next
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
