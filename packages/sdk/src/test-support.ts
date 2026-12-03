// Test-only. Bun's Request ignores `credentials` (it always reports 'include'), so a test
// cannot see which mode the SDK asked for. This subclass keeps the value the way browsers
// do: from `init`, else inherited from an input Request, else 'same-origin'.
import { afterAll, beforeAll } from 'bun:test'

const credentialsOf = new WeakMap<Request, RequestCredentials>()

class SpecRequest extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(input, init)
    const inherited = input instanceof Request ? input.credentials : 'same-origin'
    credentialsOf.set(this, init?.credentials ?? inherited)
  }
}
// An accessor, because lib.dom declares `credentials` as a readonly data property.
Object.defineProperty(SpecRequest.prototype, 'credentials', {
  get(this: Request) {
    return credentialsOf.get(this)
  },
})

/** Swaps the global Request for the spec-following one for the current test file. */
export function useSpecRequest(): void {
  const original = globalThis.Request
  beforeAll(() => {
    globalThis.Request = SpecRequest
  })
  afterAll(() => {
    globalThis.Request = original
  })
}
