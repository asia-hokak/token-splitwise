import { useQuery } from '@tanstack/solid-query'
import { unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { fetchAllPages } from '@/lib/fetch-all-pages'

const PAGE_SIZE = 100

export function useFriendOptions() {
  return useQuery(() => ({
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
  }))
}

export function useGroupOptions() {
  return useQuery(() => ({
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
  }))
}

// Its own sub-key: the settings page caches this endpoint as an infinite
// query under ['groups', 'members', id], a different cache shape.
export function useGroupMemberOptions(groupId: () => string) {
  return useQuery(() => {
    const id = groupId()
    return {
      queryKey: ['groups', 'member-options', id],
      queryFn: ({ signal }) =>
        fetchAllPages((cursor) =>
          unwrap(
            api.GET('/groups/{groupId}/members', {
              params: {
                path: { groupId: id },
                query: { limit: PAGE_SIZE, cursor },
              },
              signal,
            })
          )
        ),
      enabled: id !== '',
    }
  })
}
