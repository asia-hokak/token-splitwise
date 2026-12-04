import { setSecureContext } from '@/test/secure-context'
import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
} from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { NetworkError } from '@/lib/api'
import { PagedSection, errorMessage } from './paged-section'

describe('errorMessage', () => {
  test('a validation failure names each rejected field and why', () => {
    const error = new ApiError(
      400,
      'validation_failed',
      'request validation failed',
      {
        ends_at: 'must be in the future',
        group_id: "required unless you are friends with the provider's owner",
      }
    )
    expect(errorMessage(error)).toBe(
      "Ends at: must be in the future. Group: required unless you are friends with the provider's owner."
    )
  })

  test('a field message that already ends a sentence gets one period', () => {
    const error = new ApiError(400, 'validation_failed', 'Validation failed.', {
      base_url: 'Private addresses are not allowed.',
    })
    expect(errorMessage(error)).toBe(
      'Base URL: Private addresses are not allowed.'
    )
  })

  test.each([
    ['usd_limit', 'USD limit'],
    ['usd_limit.amount', 'USD limit'],
    ['grantee.id', 'Friend or group'],
    ['request_limit', 'Request limit'],
  ])('field %p reads as %p', (field, label) => {
    const error = new ApiError(400, 'validation_failed', 'x', {
      [field]: 'is wrong',
    })
    expect(errorMessage(error)).toBe(`${label}: is wrong.`)
  })

  test('a 503 says the server is busy', () => {
    expect(errorMessage(new ApiError(503, 'server_busy', 'busy'))).toBe(
      'The server is busy. Try again in a few seconds.'
    )
  })

  test('an API error without fields keeps its message', () => {
    expect(
      errorMessage(
        new ApiError(409, 'conflict', 'This request is no longer open.')
      )
    ).toBe('This request is no longer open.')
  })

  test('a reused Idempotency-Key says to start over', () => {
    expect(
      errorMessage(new ApiError(409, 'idempotency_conflict', 'reused key'))
    ).toBe(
      'This request was already sent with different data. Close the dialog and try again.'
    )
  })

  test.each([
    [60, 'Too many requests. Try again in 1 minute.'],
    [180, 'Too many requests. Try again in 3 minutes.'],
    [30, 'Too many requests. Try again in 30 seconds.'],
  ])('a 429 with Retry-After %i says how long to wait', (seconds, message) => {
    const error = new ApiError(
      429,
      'rate_limited',
      'too many requests; retry later',
      {},
      seconds
    )
    expect(errorMessage(error)).toBe(message)
  })

  test('a 429 without Retry-After still reads as a sentence', () => {
    expect(
      errorMessage(
        new ApiError(429, 'rate_limited', 'too many requests; retry later')
      )
    ).toBe('Too many requests. Wait a moment and try again.')
  })

  test("a code bug's TypeError keeps its own message", () => {
    expect(errorMessage(new TypeError('x is not a function'))).toBe(
      'x is not a function'
    )
  })

  test.each([
    ['Failed to fetch'],
    ['NetworkError when attempting to fetch resource.'],
  ])('a network failure (%p) says the server is unreachable', (message) => {
    expect(errorMessage(new NetworkError(new TypeError(message)))).toBe(
      "Can't reach the server. Check your connection and try again."
    )
  })

  test.each([
    [new ApiError(500, 'internal', 'internal server error')],
    [new ApiError(502, 'http_502', 'Request failed with status 502')],
  ])('a server failure hides the raw text', (error) => {
    expect(errorMessage(error)).toBe(
      'The server hit a problem. Try again in a moment.'
    )
  })

  test('a 401 says the session expired', () => {
    expect(
      errorMessage(
        new ApiError(401, 'unauthenticated', 'missing or invalid credentials')
      )
    ).toBe('Your session has expired. Sign in again.')
  })

  test('a 401 on a plain-http origin says why, not that the session expired', () => {
    setSecureContext(false)
    expect(
      errorMessage(
        new ApiError(401, 'unauthenticated', 'missing or invalid credentials')
      )
    ).toBe(
      "This address isn't secure (plain http), so your browser can't keep you signed in. Open Token Splitwise over https."
    )
  })

  test('a bare 404 says what to do', () => {
    expect(errorMessage(new ApiError(404, 'not_found', 'not found'))).toBe(
      'This no longer exists or you no longer have access. Close this and refresh.'
    )
  })

  test('a conflict passes its message through', () => {
    const message = 'a request with this Idempotency-Key is still in progress'
    expect(errorMessage(new ApiError(409, 'conflict', message))).toBe(message)
  })

  test('anything else falls back to a generic message', () => {
    expect(errorMessage('boom')).toBe('Something went wrong. Try again.')
  })
})

type Page = { items: string[]; next_cursor?: string | null }

function renderSection(fetchPage: (cursor: string | null) => Promise<Page>) {
  function Section() {
    const query = useInfiniteQuery({
      queryKey: ['items'],
      queryFn: ({ pageParam }) => fetchPage(pageParam),
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.next_cursor ?? undefined,
    })
    return (
      <PagedSection
        query={query}
        loadingLabel='Loading items…'
        errorTitle="Couldn't load items."
        empty={<p>No items</p>}
      >
        {(items) => (
          <ul aria-label='Items'>
            {items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        )}
      </PagedSection>
    )
  }
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <main id='content' tabIndex={-1}>
        <Section />
      </main>
    </QueryClientProvider>
  )
}

describe('PagedSection', () => {
  test('a list that is gone offers no Retry', async () => {
    renderSection(() =>
      Promise.reject(new ApiError(404, 'not_found', 'not found'))
    )
    const gone = await screen.findByRole('alert')
    expect(gone.textContent).toContain("Couldn't load items.")
    expect(screen.queryByRole('button') === null).toBe(true)
  })

  test('a server failure offers Retry', async () => {
    renderSection(() =>
      Promise.reject(new ApiError(500, 'internal', 'internal server error'))
    )
    await screen.findByRole('alert')
    screen.getByRole('button', { name: 'Try again' })
  })

  test('Load more sits under the list and keeps focus while it loads', async () => {
    let release: (page: Page) => void = () => {}
    renderSection((cursor) =>
      cursor === null
        ? Promise.resolve({ items: ['a'], next_cursor: 'c2' })
        : new Promise<Page>((resolve) => (release = resolve))
    )
    const more = await screen.findByRole('button', { name: 'Load more' })
    const list = screen.getByRole('list', { name: 'Items' })
    expect(
      list.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    more.focus()
    fireEvent.click(more)
    await waitFor(() => expect(more.getAttribute('aria-disabled')).toBe('true'))
    expect(document.activeElement === more).toBe(true)

    release({ items: ['b'] })
    await screen.findByText('b')
    expect(screen.queryByRole('button', { name: 'Load more' }) === null).toBe(
      true
    )
    await waitFor(() => expect(document.activeElement?.id).toBe('content'))
  })

  test('after Try again recovers, focus lands on the page content, not body', async () => {
    let fail = true
    renderSection(() =>
      fail
        ? Promise.reject(new ApiError(500, 'internal', 'internal server error'))
        : Promise.resolve({ items: ['a'] })
    )
    const retry = await screen.findByRole('button', { name: 'Try again' })
    fail = false
    retry.focus()
    fireEvent.click(retry)

    await screen.findByRole('list', { name: 'Items' })
    await waitFor(() => expect(document.activeElement?.id).toBe('content'))
  })
})
