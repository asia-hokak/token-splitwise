import type { ReactNode } from 'react'
import { mockFetch } from '@/test/fetch-mock'
import { testUser } from '@/test/render-app'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import { expect, spyOn, test } from 'bun:test'
import { useEventStream } from './use-event-stream'

class FakeEventSource {
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage = null
  onerror: (() => void) | null = null

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this)
  }

  close() {
    this.readyState = FakeEventSource.CLOSED
  }
}

test('a stream reopened after a drop refetches what missed events change', async () => {
  const realEventSource = globalThis.EventSource
  FakeEventSource.instances = []
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
  mockFetch(() => Response.json(testUser))
  const queryClient = new QueryClient()
  const invalidate = spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const { unmount } = renderHook(() => useEventStream(), { wrapper })
  try {
    const [dropped] = FakeEventSource.instances
    if (!dropped) throw new Error('no event stream opened')
    dropped.readyState = FakeEventSource.CLOSED
    dropped.onerror?.()
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(2), {
      timeout: 3000,
    })

    FakeEventSource.instances[1]?.onopen?.()

    const keys = invalidate.mock.calls.map(([filters]) =>
      String(filters?.queryKey?.[0])
    )
    expect(keys).toEqual(
      expect.arrayContaining([
        'notifications',
        'shares',
        'share-requests',
        'settlements',
        'friend-requests',
      ])
    )
  } finally {
    unmount()
    globalThis.EventSource = realEventSource
  }
})
