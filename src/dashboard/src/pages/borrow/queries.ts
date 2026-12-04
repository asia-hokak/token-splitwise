import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from '@tanstack/solid-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { usePagedQuery } from '@/lib/paging'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

export type Borrowable = components['schemas']['Borrowable']
export type ShareRequest = components['schemas']['ShareRequest']
type ShareRequestCreate = components['schemas']['ShareRequestCreate']

const outgoingKey = ['share-requests', 'outgoing']

function invalidateBorrow(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['borrow'] }),
    queryClient.invalidateQueries({ queryKey: outgoingKey }),
  ])
}

export function useBorrowable(groupId: () => string | null) {
  return usePagedQuery<Borrowable>(() => {
    const id = groupId()
    return {
      queryKey: ['borrow', { groupId: id }],
      fetchPage: ({ cursor, limit, signal }) =>
        unwrap(
          api.GET('/borrow', {
            params: { query: { group_id: id ?? undefined, cursor, limit } },
            signal,
          })
        ),
    }
  })
}

export function useOutgoingRequests() {
  return usePagedQuery<ShareRequest>(() => ({
    queryKey: outgoingKey,
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/share-requests', {
          params: { query: { direction: 'outgoing', cursor, limit } },
          signal,
        })
      ),
  }))
}

export function useAskForAccess() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (variables: {
      body: ShareRequestCreate
      idempotencyKey: string
    }) =>
      unwrap(
        api.POST('/share-requests', {
          params: { header: { 'Idempotency-Key': variables.idempotencyKey } },
          body: variables.body,
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(error, invalidateBorrow(queryClient)),
  }))
}

// Also refreshes on failure, so a request decided elsewhere shows its state.
export function useRespondToCounterOffer() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (variables: {
      requestId: string
      decision: 'accept' | 'decline'
    }) => {
      const options = { params: { path: { requestId: variables.requestId } } }
      return unwrap(
        variables.decision === 'accept'
          ? api.POST('/share-requests/{requestId}/accept', options)
          : api.POST('/share-requests/{requestId}/decline', options)
      )
    },
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(error, invalidateBorrow(queryClient)),
  }))
}
