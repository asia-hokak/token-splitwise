import { useQuery } from '@tanstack/react-query'
import { unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { fetchAllPages } from '@/lib/fetch-all-pages'

const PAGE_SIZE = 100

export function useFriendOptions() {
  return useQuery({
    queryKey: ['friends', 'options'],
    queryFn: ({ signal }) =>
      fetchAllPages((cursor) =>
        unwrap(
          api.GET('/friends', {
            params: { query: { limit: PAGE_SIZE, cursor } },
            signal,
          })
        )
      ),
  })
}

export function useGroupOptions() {
  return useQuery({
    queryKey: ['groups', 'options'],
    queryFn: ({ signal }) =>
      fetchAllPages((cursor) =>
        unwrap(
          api.GET('/groups', {
            params: { query: { limit: PAGE_SIZE, cursor } },
            signal,
          })
        )
      ),
  })
}
