import { useMutation, useQueryClient } from '@tanstack/solid-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { usePagedQuery } from '@/lib/paging'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

export type Notification = components['schemas']['Notification']

const MAX_IDS_PER_CALL = 200

export function useNotifications(unreadOnly: () => boolean) {
  return usePagedQuery<Notification>(() => ({
    queryKey: ['notifications', { unreadOnly: unreadOnly() }],
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/notifications', {
          params: {
            query: {
              cursor,
              limit,
              ...(unreadOnly() ? { unread: true } : {}),
            },
          },
          signal,
        })
      ),
  }))
}

export function useMarkRead() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: async (ids: string[]) => {
      for (let start = 0; start < ids.length; start += MAX_IDS_PER_CALL) {
        await unwrap(
          api.POST('/notifications/read', {
            body: { ids: ids.slice(start, start + MAX_IDS_PER_CALL) },
          })
        )
      }
    },
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: ['notifications'] })
      ),
  }))
}
