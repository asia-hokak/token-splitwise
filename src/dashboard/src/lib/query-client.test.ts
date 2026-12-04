import {
  MutationObserver,
  QueryObserver,
  onlineManager,
} from '@tanstack/react-query'
import { ApiError } from '@token-splitwise/sdk'
import { describe, expect, test } from 'bun:test'
import { fetchAllPages } from './fetch-all-pages'
import {
  awaitRefreshOnSuccess,
  createQueryClient,
  queryRetryDelay,
  shouldRetryQuery,
} from './query-client'

const apiError = (status: number, retryAfterSeconds?: number) =>
  new ApiError(status, `http_${status}`, 'x', {}, retryAfterSeconds)

describe('shouldRetryQuery', () => {
  test.each([400, 401, 403, 404, 409, 422])('never retries %i', (status) => {
    expect(shouldRetryQuery(0, apiError(status))).toBe(false)
  })

  test.each([500, 502, 503, 429])('retries %i', (status) => {
    expect(shouldRetryQuery(0, apiError(status))).toBe(true)
  })

  test('retries network errors', () => {
    expect(shouldRetryQuery(0, new TypeError('Failed to fetch'))).toBe(true)
  })

  test('stops after two retries', () => {
    expect(shouldRetryQuery(1, apiError(503))).toBe(true)
    expect(shouldRetryQuery(2, apiError(503))).toBe(false)
    expect(shouldRetryQuery(2, new TypeError('Failed to fetch'))).toBe(false)
  })

  test('gives up when Retry-After is longer than it will wait', () => {
    expect(shouldRetryQuery(0, apiError(429, 30))).toBe(true)
    expect(shouldRetryQuery(0, apiError(429, 31))).toBe(false)
  })
})

describe('queryRetryDelay', () => {
  test('waits for Retry-After when the server sends it', () => {
    expect(queryRetryDelay(0, apiError(429, 5))).toBe(5000)
  })

  test('backs off exponentially otherwise', () => {
    expect(queryRetryDelay(0, apiError(503))).toBe(1000)
    expect(queryRetryDelay(1, new TypeError('Failed to fetch'))).toBe(2000)
  })
})

describe('createQueryClient', () => {
  test('a 404 fails after one attempt', async () => {
    let attempts = 0
    const queryFn = async () => {
      attempts += 1
      throw apiError(404)
    }

    const pending = createQueryClient().fetchQuery({ queryKey: ['x'], queryFn })

    await expect(pending).rejects.toBeInstanceOf(ApiError)
    expect(attempts).toBe(1)
  })

  test('a 503 is attempted three times in total', async () => {
    let attempts = 0
    const queryFn = async () => {
      attempts += 1
      throw apiError(503)
    }

    const pending = createQueryClient().fetchQuery({
      queryKey: ['x'],
      queryFn,
      retryDelay: 0,
    })

    await expect(pending).rejects.toBeInstanceOf(ApiError)
    expect(attempts).toBe(3)
  })

  test('a list over the page cap fails after one attempt', async () => {
    let attempts = 0
    const queryFn = () => {
      attempts += 1
      return fetchAllPages(async () => ({ items: [1], next_cursor: 'more' }))
    }

    const pending = createQueryClient().fetchQuery({
      queryKey: ['x'],
      queryFn,
      retryDelay: 0,
    })

    await expect(pending).rejects.toThrow('This list is longer than 20 pages.')
    expect(attempts).toBe(1)
  })

  test('an offline mutation fails at once instead of pausing', async () => {
    onlineManager.setOnline(false)
    try {
      const mutation = new MutationObserver(createQueryClient(), {
        mutationFn: async () => {
          throw new TypeError('Failed to fetch')
        },
      })
      const settled = mutation.mutate().then(
        () => 'resolved',
        (error: Error) => error.message
      )
      const stillPaused = new Promise((resolve) =>
        setTimeout(() => resolve('paused'), 100)
      )

      expect(await Promise.race([settled, stillPaused])).toBe('Failed to fetch')
    } finally {
      onlineManager.setOnline(true)
    }
  })

  test('a failed mutation rejects without waiting for a retrying refetch', async () => {
    const queryClient = createQueryClient()
    queryClient.setQueryData(['list'], [])
    const unsubscribe = new QueryObserver(queryClient, {
      queryKey: ['list'],
      queryFn: async () => {
        throw new TypeError('Failed to fetch')
      },
      staleTime: Infinity,
    }).subscribe(() => {})
    try {
      const mutation = new MutationObserver(queryClient, {
        mutationFn: async () => {
          throw new TypeError('Failed to fetch')
        },
        onSettled: (_data, error) =>
          awaitRefreshOnSuccess(
            error,
            queryClient.invalidateQueries({ queryKey: ['list'] })
          ),
      })
      const settled = mutation.mutate().then(
        () => 'resolved',
        () => 'rejected'
      )
      const stillWaiting = new Promise((resolve) =>
        setTimeout(() => resolve('waiting'), 100)
      )

      expect(await Promise.race([settled, stillWaiting])).toBe('rejected')
      expect(queryClient.getQueryState(['list'])?.fetchStatus).toBe('fetching')
    } finally {
      unsubscribe()
      await queryClient.cancelQueries()
    }
  })
})
