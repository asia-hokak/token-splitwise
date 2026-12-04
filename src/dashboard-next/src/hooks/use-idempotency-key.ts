// A retry of the same body must reuse its key so the server acts once; a
// changed body is a new operation and gets a new key.
export function useIdempotencyKey() {
  let last: { body: string; key: string } | undefined
  return (body: unknown) => {
    const serialized = JSON.stringify(body)
    if (last?.body !== serialized) {
      last = { body: serialized, key: crypto.randomUUID() }
    }
    return last.key
  }
}
