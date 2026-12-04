import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { PAGE_SIZE, cursorPages } from '@/lib/fetch-all-pages'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

type ShareRequestCreate = components['schemas']['ShareRequestCreate']

const borrowKeys = {
  all: ['borrow'] as const,
  borrowable: (groupId: string | null) => ['borrow', { groupId }] as const,
  outgoing: ['share-requests', 'outgoing'] as const,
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
    ...cursorPages,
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
    ...cursorPages,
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
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(error, invalidateBorrow(queryClient)),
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
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(error, invalidateBorrow(queryClient)),
  })
}
