import { useRef } from 'react'

// A retry of the same body must reuse its key so the server acts once; a
// changed body is a new operation and gets a new key.
export function useIdempotencyKey() {
  const last = useRef<{ body: string; key: string } | null>(null)
  return (body: unknown) => {
    const serialized = JSON.stringify(body)
    if (last.current?.body !== serialized) {
      last.current = { body: serialized, key: crypto.randomUUID() }
    }
    return last.current.key
  }
}
