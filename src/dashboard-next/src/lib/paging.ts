import {
  type InfiniteData,
  type QueryKey,
  type UseInfiniteQueryResult,
  useInfiniteQuery,
} from '@tanstack/solid-query'
import { isStatus, isUnauthorized } from './api'
import { PAGE_SIZE, cursorPages } from './fetch-all-pages'

export type Page<T> = { items: T[]; next_cursor?: string | null }

export type PageRequest = {
  cursor: string | undefined
  limit: number
  signal: AbortSignal
}

export type PagedQuery<T> = UseInfiniteQueryResult<InfiniteData<Page<T>>>

// Every paged list asks for a bounded page; React's notifications list sent
// no limit and took the server default.
export function usePagedQuery<T>(
  options: () => {
    queryKey: QueryKey
    fetchPage: (request: PageRequest) => Promise<Page<T>>
    enabled?: boolean
  }
): PagedQuery<T> {
  return useInfiniteQuery(() => {
    const { queryKey, fetchPage, enabled } = options()
    return {
      queryKey,
      enabled,
      queryFn: ({ pageParam, signal }) =>
        fetchPage({ cursor: pageParam, limit: PAGE_SIZE, signal }),
      ...cursorPages,
    }
  })
}

export function pagedItems<T>(query: PagedQuery<T>): T[] {
  return query.data?.pages.flatMap((page) => page.items) ?? []
}

// What a paged section shows, in PagedSection's order: loading, a failed
// first page, an empty list, then the list (with Load more and its error).
export function pagedStatus(
  query: PagedQuery<unknown>
): 'loading' | 'error' | 'empty' | 'list' {
  if (query.isPending) return 'loading'
  if (!query.data) return 'error'
  return pagedItems(query).length === 0 ? 'empty' : 'list'
}

// Signing in again, a permission or a missing object is not fixed by a retry.
export function retryCanWork(error: unknown) {
  return (
    !isUnauthorized(error) && !isStatus(error, 403) && !isStatus(error, 404)
  )
}
