import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query'
import { unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { cursorPages } from '@/lib/fetch-all-pages'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

export type { Notification } from '@token-splitwise/sdk'

const MAX_IDS_PER_CALL = 200

export function useNotifications(unreadOnly: boolean) {
  return useInfiniteQuery({
    queryKey: ['notifications', { unreadOnly }],
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/notifications', {
          params: {
            query: {
              cursor: pageParam,
              ...(unreadOnly ? { unread: true } : {}),
            },
          },
          signal,
        })
      ),
    ...cursorPages,
  })
}

export function useMarkRead() {
  const queryClient = useQueryClient()
  return useMutation({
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
  })
}
