import { createMemo } from 'solid-js'
import {
  type QueryKey,
  useMutation,
  useQueryClient,
} from '@tanstack/solid-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api, removeOrGone } from '@/lib/api'
import { pagedItems, usePagedQuery } from '@/lib/paging'
import { awaitRefreshOnSuccess } from '@/lib/query-client'
import type { ShareAction } from './data'

type Provider = components['schemas']['Provider']
type ProviderCreate = components['schemas']['ProviderCreate']
type ProviderUpdate = components['schemas']['ProviderUpdate']
type ShareCreate = components['schemas']['ShareCreate']
type ShareUpdate = components['schemas']['ShareUpdate']
type ShareStatus = components['schemas']['ShareStatus']
type ShareTerms = components['schemas']['ShareTerms']

const keys = {
  providers: ['providers'],
  shares: ['shares'],
  incoming: ['share-requests', 'incoming'],
} satisfies Record<string, QueryKey>

export function useProviders() {
  return usePagedQuery(() => ({
    queryKey: keys.providers,
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/providers', { params: { query: { cursor, limit } }, signal })
      ),
  }))
}

// The providers loaded so far, by id: share rows and requests name theirs.
export function useProviderIndex() {
  const providers = useProviders()
  return createMemo(
    () =>
      new Map<string, Provider>(
        pagedItems(providers).map((provider) => [provider.id, provider])
      )
  )
}

export function useShares(status: () => ShareStatus | null) {
  return usePagedQuery(() => ({
    queryKey: [...keys.shares, { status: status() }],
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/shares', {
          params: {
            query: { status: status() ?? undefined, cursor, limit },
          },
          signal,
        })
      ),
  }))
}

export function useIncomingRequests() {
  return usePagedQuery(() => ({
    queryKey: keys.incoming,
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/share-requests', {
          params: { query: { direction: 'incoming', cursor, limit } },
          signal,
        })
      ),
  }))
}

function useInvalidate(...queryKeys: QueryKey[]) {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      queryKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey }))
    )
}

export function useSaveProvider() {
  const onSuccess = useInvalidate(keys.providers)
  return useMutation(() => ({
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
  }))
}

export function useDeleteProvider() {
  // The server also revokes its shares and declines its open requests.
  const onSuccess = useInvalidate(keys.providers, keys.shares, keys.incoming)
  return useMutation(() => ({
    mutationFn: (providerId: string) =>
      removeOrGone(
        api.DELETE('/providers/{providerId}', {
          params: { path: { providerId } },
        })
      ),
    onSuccess,
  }))
}

export function useCreateShare() {
  const onSuccess = useInvalidate(keys.shares)
  return useMutation(() => ({
    mutationFn: (input: { body: ShareCreate; idempotencyKey: string }) =>
      unwrap(
        api.POST('/shares', {
          params: { header: { 'Idempotency-Key': input.idempotencyKey } },
          body: input.body,
        })
      ),
    onSuccess,
  }))
}

export function useUpdateShare() {
  const onSuccess = useInvalidate(keys.shares)
  return useMutation(() => ({
    mutationFn: (input: { shareId: string; body: ShareUpdate }) =>
      unwrap(
        api.PATCH('/shares/{shareId}', {
          params: { path: { shareId: input.shareId } },
          body: input.body,
        })
      ),
    onSuccess,
  }))
}

export function useChangeShareState() {
  const onSuccess = useInvalidate(keys.shares)
  return useMutation(() => ({
    mutationFn: (input: { shareId: string; action: ShareAction }) =>
      unwrap(
        api.POST('/shares/{shareId}/{action}', {
          params: { path: input },
        })
      ),
    onSuccess,
  }))
}

export function useAcceptRequest() {
  const invalidate = useInvalidate(keys.incoming, keys.shares)
  return useMutation(() => ({
    mutationFn: (requestId: string) =>
      unwrap(
        api.POST('/share-requests/{requestId}/accept', {
          params: { path: { requestId } },
        })
      ),
    onSettled: (_data: unknown, error: unknown) =>
      awaitRefreshOnSuccess(error, invalidate()),
  }))
}

export function useDeclineRequest() {
  const invalidate = useInvalidate(keys.incoming)
  return useMutation(() => ({
    mutationFn: (requestId: string) =>
      unwrap(
        api.POST('/share-requests/{requestId}/decline', {
          params: { path: { requestId } },
        })
      ),
    onSettled: (_data: unknown, error: unknown) =>
      awaitRefreshOnSuccess(error, invalidate()),
  }))
}

export function useCounterRequest() {
  const invalidate = useInvalidate(keys.incoming)
  return useMutation(() => ({
    mutationFn: (input: { requestId: string; terms: ShareTerms }) =>
      unwrap(
        api.POST('/share-requests/{requestId}/counter', {
          params: { path: { requestId: input.requestId } },
          body: input.terms,
        })
      ),
    onSettled: (_data: unknown, error: unknown) =>
      awaitRefreshOnSuccess(error, invalidate()),
  }))
}
