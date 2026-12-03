import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { fetchAllPages } from '@/lib/fetch-all-pages'

type ShareRequestCreate = components['schemas']['ShareRequestCreate']

const PAGE_SIZE = 50

export const borrowKeys = {
  all: ['borrow'] as const,
  borrowable: (groupId: string | null) => ['borrow', { groupId }] as const,
  outgoing: ['share-requests', 'outgoing'] as const,
  groups: ['groups', 'options'] as const,
}

function invalidateBorrow(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: borrowKeys.all }),
    queryClient.invalidateQueries({ queryKey: borrowKeys.outgoing }),
  ])
}

export function useBorrowable(groupId: string | null) {
  return useInfiniteQuery({
    queryKey: borrowKeys.borrowable(groupId),
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/borrow', {
          params: {
            query: {
              group_id: groupId ?? undefined,
              cursor: pageParam,
              limit: PAGE_SIZE,
            },
          },
          signal,
        })
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  })
}

export function useOutgoingRequests() {
  return useInfiniteQuery({
    queryKey: borrowKeys.outgoing,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/share-requests', {
          params: {
            query: {
              direction: 'outgoing',
              cursor: pageParam,
              limit: PAGE_SIZE,
            },
          },
          signal,
        })
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  })
}

export function useGroupOptions() {
  return useQuery({
    queryKey: borrowKeys.groups,
    queryFn: ({ signal }) =>
      fetchAllPages((cursor) =>
        unwrap(
          api.GET('/groups', {
            params: { query: { limit: 100, cursor } },
            signal,
          })
        )
      ),
  })
}

export function useAskForAccess() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      body,
      idempotencyKey,
    }: {
      body: ShareRequestCreate
      idempotencyKey: string
    }) =>
      unwrap(
        api.POST('/share-requests', {
          params: { header: { 'Idempotency-Key': idempotencyKey } },
          body,
        })
      ),
    onSuccess: () => invalidateBorrow(queryClient),
  })
}

export function useRespondToCounterOffer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      requestId,
      decision,
    }: {
      requestId: string
      decision: 'accept' | 'decline'
    }) =>
      unwrap(
        decision === 'accept'
          ? api.POST('/share-requests/{requestId}/accept', {
              params: { path: { requestId } },
            })
          : api.POST('/share-requests/{requestId}/decline', {
              params: { path: { requestId } },
            })
      ),
    onSuccess: () => invalidateBorrow(queryClient),
  })
}
