import type { ReactNode } from 'react'
import { mockFetch } from '@/test/fetch-mock'
import { renderPage } from '@/test/render'
import { testUser } from '@/test/render-app'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { toast } from 'sonner'
import { SEEN_IDS_CAP, useEventStream } from './use-event-stream'

class FakeEventSource {
  static readonly CLOSED = 2
  static instances: FakeEventSource[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((message: { data: string }) => void) | null = null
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

describe('deduplicating at-least-once delivery', () => {
  const realEventSource = globalThis.EventSource

  function Stream() {
    useEventStream()
    return null
  }

  function renderStream() {
    FakeEventSource.instances = []
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    mockFetch(() => Response.json(testUser))
    const { queryClient, unmount } = renderPage(<Stream />)
    const invalidate = spyOn(queryClient, 'invalidateQueries')
    const invalidations = (key: string) =>
      invalidate.mock.calls.filter(
        ([filters]) => filters?.queryKey?.[0] === key
      ).length
    const invalidatedKeys = () =>
      invalidate.mock.calls
        .map(([filters]) => String(filters?.queryKey?.[0]))
        .sort()
        .join(',')
    return { invalidations, invalidatedKeys, unmount }
  }

  const emit = (
    stream: FakeEventSource | undefined,
    id: string,
    kind = 'settlement_decided'
  ) =>
    act(() =>
      stream?.onmessage?.({
        data: JSON.stringify({
          type: 'notification',
          notification: {
            id,
            kind,
            title: `Payment ${id} confirmed`,
            created_at: '2026-12-01T10:00:00Z',
          },
        }),
      })
    )

  const toastCount = (id: string) =>
    screen.queryAllByText(`Payment ${id} confirmed`).length
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

  afterEach(() => {
    globalThis.EventSource = realEventSource
  })

  // A body names who, which provider and which group: up to ~280 characters.
  test('a live notification toast stays up for 10 seconds', async () => {
    const { unmount } = renderStream()
    emit(FakeEventSource.instances[0], 'n_9')

    await waitFor(() => expect(toastCount('n_9')).toBe(1))
    const shown = toast
      .getToasts()
      .find((item) => 'title' in item && item.title === 'Payment n_9 confirmed')
    expect(shown && 'duration' in shown ? shown.duration : undefined).toBe(
      10_000
    )
    unmount()
  })

  test('the same event twice toasts and invalidates once', async () => {
    const { invalidations, unmount } = renderStream()
    const [stream] = FakeEventSource.instances

    emit(stream, 'n_1')
    emit(stream, 'n_1')

    await waitFor(() => expect(toastCount('n_1')).toBe(1))
    await settle()
    expect(toastCount('n_1')).toBe(1)
    expect(invalidations('notifications')).toBe(1)
    expect(invalidations('settlements')).toBe(1)
    expect(invalidations('friends')).toBe(1)
    unmount()
  })

  test('an older id after a newer one is still processed', async () => {
    const { invalidations, unmount } = renderStream()
    const [stream] = FakeEventSource.instances

    emit(stream, 'n_7')
    emit(stream, 'n_5')

    await waitFor(() => expect(toastCount('n_5')).toBe(1))
    expect(toastCount('n_7')).toBe(1)
    expect(invalidations('settlements')).toBe(2)
    unmount()
  })

  test('a duplicate after a reconnect is dropped', async () => {
    const { invalidations, unmount } = renderStream()
    const [first] = FakeEventSource.instances
    emit(first, 'n_1')
    await waitFor(() => expect(toastCount('n_1')).toBe(1))

    if (first) first.readyState = FakeEventSource.CLOSED
    act(() => first?.onerror?.())
    await waitFor(() => expect(FakeEventSource.instances.length).toBe(2), {
      timeout: 3000,
    })
    const second = FakeEventSource.instances[1]
    act(() => second?.onopen?.())
    const afterReopen = invalidations('settlements')

    emit(second, 'n_1')

    await settle()
    expect(toastCount('n_1')).toBe(1)
    expect(invalidations('settlements')).toBe(afterReopen)
    unmount()
  })

  test('a third refused stream in a row says live updates are paused', async () => {
    const { unmount } = renderStream()
    const paused =
      'Live updates are paused. Close other Token Splitwise tabs or reload this one.'
    const refuse = async (index: number) => {
      await waitFor(
        () => expect(FakeEventSource.instances.length).toBe(index + 1),
        { timeout: 3000 }
      )
      const stream = FakeEventSource.instances[index]
      if (stream) stream.readyState = FakeEventSource.CLOSED
      act(() => stream?.onerror?.())
    }

    await refuse(0)
    await refuse(1)
    await settle()
    expect(screen.queryAllByText(paused).length).toBe(0)

    await refuse(2)
    await waitFor(() => expect(screen.queryAllByText(paused).length).toBe(1))
    unmount()
  }, 10_000)

  test('remembers only the most recent ids, oldest forgotten first', () => {
    const { invalidations, unmount } = renderStream()
    const [stream] = FakeEventSource.instances
    for (let i = 0; i <= SEEN_IDS_CAP; i++) emit(stream, `n_${i}`)
    const processed = invalidations('notifications')

    emit(stream, `n_${SEEN_IDS_CAP}`)
    expect(invalidations('notifications')).toBe(processed)

    emit(stream, 'n_0')
    expect(invalidations('notifications')).toBe(processed + 1)
    unmount()
  })

  test('an accepted friend request refreshes friends and borrow, once', async () => {
    const { invalidatedKeys, unmount } = renderStream()
    const [stream] = FakeEventSource.instances

    emit(stream, 'n_1', 'friend_request_accepted')

    await waitFor(() => expect(toastCount('n_1')).toBe(1))
    await settle()
    expect(toastCount('n_1')).toBe(1)
    expect(invalidatedKeys()).toBe('borrow,friends,notifications')
    unmount()
  })

  test('a changed share refreshes shares, borrow, groups and friends, once', async () => {
    const { invalidatedKeys, unmount } = renderStream()
    const [stream] = FakeEventSource.instances

    emit(stream, 'n_1', 'share_changed')

    await waitFor(() => expect(toastCount('n_1')).toBe(1))
    await settle()
    expect(toastCount('n_1')).toBe(1)
    expect(invalidatedKeys()).toBe('borrow,friends,groups,notifications,shares')
    unmount()
  })

  test('a password change refreshes only notifications, once', async () => {
    const { invalidatedKeys, unmount } = renderStream()
    const [stream] = FakeEventSource.instances

    emit(stream, 'n_1', 'password_changed')

    await waitFor(() => expect(toastCount('n_1')).toBe(1))
    await settle()
    expect(toastCount('n_1')).toBe(1)
    expect(invalidatedKeys()).toBe('notifications')
    unmount()
  })

  describe('resuming after a hard close', () => {
    const EVENTS_URL = 'http://dashboard.test/api/events'

    async function reconnect(stream: FakeEventSource | undefined) {
      const count = FakeEventSource.instances.length
      if (stream) stream.readyState = FakeEventSource.CLOSED
      act(() => stream?.onerror?.())
      await waitFor(
        () => expect(FakeEventSource.instances.length).toBe(count + 1),
        { timeout: 3000 }
      )
      return FakeEventSource.instances[count]
    }

    test('the first connection asks for no replay', () => {
      const { unmount } = renderStream()
      expect(FakeEventSource.instances[0]?.url ?? '').toBe(EVENTS_URL)
      unmount()
    })

    test('a replacement stream resumes after the last event received', async () => {
      const { unmount } = renderStream()
      const [first] = FakeEventSource.instances
      emit(first, 'n_5')

      const second = await reconnect(first)

      expect(second?.url ?? '').toBe(`${EVENTS_URL}?last_event_id=n_5`)
      unmount()
    })

    test('resumes from the last id received, not the highest', async () => {
      const { unmount } = renderStream()
      const [first] = FakeEventSource.instances
      emit(first, 'n_7')
      emit(first, 'n_5')

      const second = await reconnect(first)

      expect(second?.url ?? '').toBe(`${EVENTS_URL}?last_event_id=n_5`)
      unmount()
    })

    test('a replayed event after the resume still toasts once', async () => {
      const { unmount } = renderStream()
      const [first] = FakeEventSource.instances
      emit(first, 'n_5')
      await waitFor(() => expect(toastCount('n_5')).toBe(1))

      const second = await reconnect(first)
      act(() => second?.onopen?.())
      emit(second, 'n_5')

      await settle()
      expect(toastCount('n_5')).toBe(1)
      unmount()
    })
  })
})
