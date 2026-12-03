// Bun's Request always reports credentials 'include', hiding the SDK's choice from tests.
// This keeps it as browsers do: from `init`, else the input Request, else 'same-origin'.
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
