import { useMutation, useQuery, useQueryClient } from '@tanstack/solid-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api, removeOrGone } from '@/lib/api'
import { usePagedQuery } from '@/lib/paging'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

export type ApiKey = components['schemas']['ApiKey']
export type Friend = components['schemas']['Friend']
export type FriendRequest = components['schemas']['FriendRequest']
export type Group = components['schemas']['Group']
export type GroupMember = components['schemas']['GroupMember']
export type GroupRole = Group['my_role']
type GroupWrite = components['schemas']['GroupWrite']
type RequestDirection = 'incoming' | 'outgoing'

// Other pages cache non-paged lists under the bare ['friends'] and ['groups']
// roots; the sub-keys keep the paged shape apart while a prefix invalidation
// still refreshes both.
const keys = {
  apiKeys: ['api-keys'],
  friends: ['friends'],
  friendList: ['friends', 'list'],
  friendRequests: ['friend-requests'],
  friendRequestList: (direction: RequestDirection) => [
    'friend-requests',
    direction,
  ],
  groups: ['groups'],
  groupList: ['groups', 'list'],
  group: (groupId: string) => ['groups', 'detail', groupId],
  members: (groupId: string) => ['groups', 'members', groupId],
  // The Borrow page's root: friendships and group membership decide it.
  borrow: ['borrow'],
  borrowable: (groupId: string) => ['borrow', { groupId }],
  balances: ['balances'],
}

export function useApiKeys() {
  return usePagedQuery(() => ({
    queryKey: keys.apiKeys,
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/me/api-keys', {
          params: { query: { limit, cursor } },
          signal,
        })
      ),
  }))
}

export function useFriends() {
  return usePagedQuery(() => ({
    queryKey: keys.friendList,
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/friends', { params: { query: { limit, cursor } }, signal })
      ),
  }))
}

export function useFriendRequests(direction: RequestDirection) {
  return usePagedQuery(() => ({
    queryKey: keys.friendRequestList(direction),
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/friend-requests', {
          params: { query: { direction, limit, cursor } },
          signal,
        })
      ),
  }))
}

export function useGroups() {
  return usePagedQuery(() => ({
    queryKey: keys.groupList,
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/groups', { params: { query: { limit, cursor } }, signal })
      ),
  }))
}

export function useGroup(groupId: () => string) {
  return useQuery(() => ({
    queryKey: keys.group(groupId()),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/groups/{groupId}', {
          params: { path: { groupId: groupId() } },
          signal,
        })
      ),
  }))
}

export function useGroupMembers(groupId: () => string) {
  return usePagedQuery(() => ({
    queryKey: keys.members(groupId()),
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/groups/{groupId}/members', {
          params: { path: { groupId: groupId() }, query: { limit, cursor } },
          signal,
        })
      ),
  }))
}

// The Borrow page caches the same list under this key, in the same shape.
export function useGroupBorrowable(groupId: () => string) {
  return usePagedQuery(() => ({
    queryKey: keys.borrowable(groupId()),
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/borrow', {
          params: { query: { group_id: groupId(), limit, cursor } },
          signal,
        })
      ),
  }))
}

export function useBalances() {
  return useQuery(() => ({
    queryKey: keys.balances,
    queryFn: ({ signal }) => unwrap(api.GET('/balances', { signal })),
  }))
}

// The current session survives, so nothing cached is stale.
export function useLogoutOtherSessions() {
  return useMutation(() => ({
    mutationFn: () =>
      unwrap(api.POST('/auth/logout-all', { body: { keep_current: true } })),
  }))
}

// gcTime 0 drops the passwords held in the mutation variables on unmount.
export function useChangePassword() {
  return useMutation(() => ({
    gcTime: 0,
    mutationFn: (body: { current_password: string; new_password: string }) =>
      unwrap(api.POST('/me/password', { body })),
  }))
}

// The secret lives only in this mutation's state: gcTime 0 drops it from the
// mutation cache once the dialog unmounts.
export function useCreateApiKey() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    gcTime: 0,
    mutationFn: (name: string) =>
      unwrap(api.POST('/me/api-keys', { body: { name } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.apiKeys }),
  }))
}

export function useRevokeApiKey() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (keyId: string) =>
      removeOrGone(
        api.DELETE('/me/api-keys/{keyId}', { params: { path: { keyId } } })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: keys.apiKeys })
      ),
  }))
}

export function useRemoveFriend() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (userId: string) =>
      removeOrGone(
        api.DELETE('/friends/{userId}', { params: { path: { userId } } })
      ),
    // The server revokes shares too, so every page's data may be stale.
    onSuccess: () => queryClient.invalidateQueries(),
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: keys.friends })
    },
  }))
}

export function useSendFriendRequest() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (handle: string) =>
      unwrap(api.POST('/friend-requests', { body: { handle } })),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: keys.friendRequestList('outgoing'),
      }),
  }))
}

export function useRespondFriendRequest() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: ({
      requestId,
      decision,
    }: {
      requestId: string
      decision: 'accept' | 'decline'
    }) =>
      unwrap(
        api.POST('/friend-requests/{requestId}/{decision}', {
          params: { path: { requestId, decision } },
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        Promise.all([
          queryClient.invalidateQueries({ queryKey: keys.friendRequests }),
          queryClient.invalidateQueries({ queryKey: keys.friends }),
          queryClient.invalidateQueries({ queryKey: keys.borrow }),
        ])
      ),
  }))
}

export function useCreateGroup() {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (body: GroupWrite) => unwrap(api.POST('/groups', { body })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.groups }),
  }))
}

export function useUpdateGroup(groupId: () => string) {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (body: GroupWrite) =>
      unwrap(
        api.PATCH('/groups/{groupId}', {
          params: { path: { groupId: groupId() } },
          body,
        })
      ),
    // Settled, not success: after a 403 the cached my_role is stale too.
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: keys.groups })
      ),
  }))
}

export function useAddGroupMember(groupId: () => string) {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: (userId: string) =>
      unwrap(
        api.POST('/groups/{groupId}/members', {
          params: { path: { groupId: groupId() } },
          body: { user_id: userId },
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: keys.groups })
      ),
  }))
}

export function useRemoveGroupMember(groupId: () => string) {
  const queryClient = useQueryClient()
  return useMutation(() => ({
    mutationFn: ({ userId }: { userId: string; leaving: boolean }) =>
      removeOrGone(
        api.DELETE('/groups/{groupId}/members/{userId}', {
          params: { path: { groupId: groupId(), userId } },
        })
      ),
    // Leaving revokes our group shares, which other pages show. Removing
    // someone else revokes theirs to the group, which Borrow shows.
    onSettled: (_data, error, { leaving }) =>
      awaitRefreshOnSuccess(
        error,
        leaving && !error
          ? queryClient.invalidateQueries()
          : Promise.all([
              queryClient.invalidateQueries({ queryKey: keys.groups }),
              queryClient.invalidateQueries({ queryKey: keys.borrow }),
            ])
      ),
  }))
}
