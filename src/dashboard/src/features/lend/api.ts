import { useMemo } from 'react'
import {
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api, removeOrGone } from '@/lib/api'
import { PAGE_SIZE, cursorPages } from '@/lib/fetch-all-pages'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

type ProviderCreate = components['schemas']['ProviderCreate']
type ProviderUpdate = components['schemas']['ProviderUpdate']
type Provider = components['schemas']['Provider']
type ShareCreate = components['schemas']['ShareCreate']
type ShareUpdate = components['schemas']['ShareUpdate']
type ShareStatus = components['schemas']['ShareStatus']
type ShareTerms = components['schemas']['ShareTerms']
export type ShareAction = 'pause' | 'resume' | 'revoke'

const lendKeys = {
  providers: ['providers'] as const,
  shares: ['shares'] as const,
  sharesBy: (status: ShareStatus | null) => ['shares', { status }] as const,
  incoming: ['share-requests', 'incoming'] as const,
}

export function useProviders() {
  return useInfiniteQuery({
    queryKey: lendKeys.providers,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/providers', {
          params: { query: { cursor: pageParam, limit: PAGE_SIZE } },
          signal,
        })
      ),
    ...cursorPages,
  })
}

export function useProviderIndex() {
  const { data } = useProviders()
  return useMemo(
    () =>
      new Map<string, Provider>(
        data?.pages.flatMap((page) =>
          page.items.map((provider) => [provider.id, provider])
        )
      ),
    [data]
  )
}

export function useShares(status: ShareStatus | null) {
  return useInfiniteQuery({
    queryKey: lendKeys.sharesBy(status),
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/shares', {
          params: {
            query: {
              status: status ?? undefined,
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

export function useIncomingRequests() {
  return useInfiniteQuery({
    queryKey: lendKeys.incoming,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/share-requests', {
          params: {
            query: {
              direction: 'incoming',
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

function useInvalidate(...keys: QueryKey[]) {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }))
    )
}

export function useSaveProvider() {
  const onSuccess = useInvalidate(lendKeys.providers)
  return useMutation({
    mutationFn: (
      input:
        | { id: null; body: ProviderCreate }
        | { id: string; body: ProviderUpdate }
    ) =>
      input.id === null
        ? unwrap(api.POST('/providers', { body: input.body }))
        : unwrap(
            api.PATCH('/providers/{providerId}', {
              params: { path: { providerId: input.id } },
              body: input.body,
            })
          ),
    onSuccess,
    // The variables hold the upstream credential; drop them once unmounted.
    gcTime: 0,
  })
}

export function useDeleteProvider() {
  // The server also declines the provider's open requests.
  const onSuccess = useInvalidate(
    lendKeys.providers,
    lendKeys.shares,
    lendKeys.incoming
  )
  return useMutation({
    mutationFn: (providerId: string) =>
      removeOrGone(
        api.DELETE('/providers/{providerId}', {
          params: { path: { providerId } },
        })
      ),
    onSuccess,
  })
}

export function useCreateShare() {
  const onSuccess = useInvalidate(lendKeys.shares)
  return useMutation({
    mutationFn: ({
      body,
      idempotencyKey,
    }: {
      body: ShareCreate
      idempotencyKey: string
    }) =>
      unwrap(
        api.POST('/shares', {
          params: { header: { 'Idempotency-Key': idempotencyKey } },
          body,
        })
      ),
    onSuccess,
  })
}

export function useUpdateShare() {
  const onSuccess = useInvalidate(lendKeys.shares)
  return useMutation({
    mutationFn: ({ shareId, body }: { shareId: string; body: ShareUpdate }) =>
      unwrap(
        api.PATCH('/shares/{shareId}', {
          params: { path: { shareId } },
          body,
        })
      ),
    onSuccess,
  })
}

export function useChangeShareState() {
  const onSuccess = useInvalidate(lendKeys.shares)
  return useMutation({
    mutationFn: ({
      shareId,
      action,
    }: {
      shareId: string
      action: ShareAction
    }) =>
      unwrap(
        api.POST('/shares/{shareId}/{action}', {
          params: { path: { shareId, action } },
        })
      ),
    onSuccess,
  })
}

export function useAcceptRequest() {
  const invalidate = useInvalidate(lendKeys.incoming, lendKeys.shares)
  return useMutation({
    mutationFn: (requestId: string) =>
      unwrap(
        api.POST('/share-requests/{requestId}/accept', {
          params: { path: { requestId } },
        })
      ),
    onSettled: (_data, error) => awaitRefreshOnSuccess(error, invalidate()),
  })
}

export function useDeclineRequest() {
  const invalidate = useInvalidate(lendKeys.incoming)
  return useMutation({
    mutationFn: (requestId: string) =>
      unwrap(
        api.POST('/share-requests/{requestId}/decline', {
          params: { path: { requestId } },
        })
      ),
    onSettled: (_data, error) => awaitRefreshOnSuccess(error, invalidate()),
  })
}

export function useCounterRequest() {
  const invalidate = useInvalidate(lendKeys.incoming)
  return useMutation({
    mutationFn: ({
      requestId,
      terms,
    }: {
      requestId: string
      terms: ShareTerms
    }) =>
      unwrap(
        api.POST('/share-requests/{requestId}/counter', {
          params: { path: { requestId } },
          body: terms,
        })
      ),
    onSettled: (_data, error) => awaitRefreshOnSuccess(error, invalidate()),
  })
}
