// Bun's Request always reports credentials 'include', hiding the SDK's choice from tests.
// This keeps it as browsers do: from `init`, else the input Request, else 'same-origin'.
import type { Server } from 'bun'
import { afterAll, beforeAll } from 'bun:test'

const credentialsOf = new WeakMap<Request, RequestCredentials>()

class SpecRequest extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init)
    const inherited =
      input instanceof Request ? input.credentials : 'same-origin'
    credentialsOf.set(this, init?.credentials ?? inherited)
  }
}
// An accessor, because lib.dom declares `credentials` as a readonly data property.
Object.defineProperty(SpecRequest.prototype, 'credentials', {
  get(this: Request) {
    return credentialsOf.get(this)
  },
})

export function useSpecRequest(): void {
  const original = globalThis.Request
  beforeAll(() => {
    globalThis.Request = SpecRequest
  })
  afterAll(() => {
    globalThis.Request = original
  })
}

export function useRedirectServers() {
  const seen = { redirector: [] as string[], target: [] as string[] }
  let target: Server<undefined> | undefined
  let redirector: Server<undefined> | undefined
  beforeAll(() => {
    target = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        seen.target.push(request.headers.get('Authorization') ?? '')
        return new Response(null, { status: 204 })
      },
    })
    const location = `${target.url.origin}/api/me`
    redirector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        seen.redirector.push(request.headers.get('Authorization') ?? '')
        return new Response(null, {
          status: 302,
          headers: { Location: location },
        })
      },
    })
  })
  afterAll(async () => {
    await Promise.all([redirector?.stop(true), target?.stop(true)])
  })
  return {
    seen,
    baseUrl: () => `${redirector?.url.origin}/api`,
  }
}
