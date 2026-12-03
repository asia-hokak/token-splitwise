import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'

type ShareRequestCreate = components['schemas']['ShareRequestCreate']

const PAGE_SIZE = 50

export const borrowKeys = {
  borrowable: (groupId: string | null) => ['borrow', { groupId }] as const,
  outgoing: ['share-requests', 'outgoing'] as const,
  groups: ['groups', 'options'] as const,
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
      unwrap(api.GET('/groups', { params: { query: { limit: 100 } }, signal })),
    select: (page) => page.items,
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
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['borrow'] }),
        queryClient.invalidateQueries({ queryKey: borrowKeys.outgoing }),
      ]),
  })
}

export function useAcceptCounterOffer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (requestId: string) =>
      unwrap(
        api.POST('/share-requests/{requestId}/accept', {
          params: { path: { requestId } },
        })
      ),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['borrow'] }),
        queryClient.invalidateQueries({ queryKey: borrowKeys.outgoing }),
      ]),
  })
}
