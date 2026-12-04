import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api, removeOrGone } from '@/lib/api'
import { PAGE_SIZE, cursorPages } from '@/lib/fetch-all-pages'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

export type ApiKey = components['schemas']['ApiKey']
export type Friend = components['schemas']['Friend']
export type FriendRequest = components['schemas']['FriendRequest']
export type Group = components['schemas']['Group']
export type GroupMember = components['schemas']['GroupMember']
type GroupWrite = components['schemas']['GroupWrite']
type RequestDirection = 'incoming' | 'outgoing'

// Other features cache non-paged lists under the bare ['friends'] and
// ['groups'] keys; the sub-keys keep the infinite-query shape apart while a
// prefix invalidation still refreshes both.
const settingsKeys = {
  apiKeys: ['api-keys'] as const,
  friends: ['friends'] as const,
  friendList: ['friends', 'list'] as const,
  friendRequests: ['friend-requests'] as const,
  friendRequestList: (direction: RequestDirection) =>
    ['friend-requests', direction] as const,
  groups: ['groups'] as const,
  groupList: ['groups', 'list'] as const,
  group: (groupId: string) => ['groups', 'detail', groupId] as const,
  members: (groupId: string) => ['groups', 'members', groupId] as const,
  // The Borrow page's prefix: friendships and group membership decide it.
  borrow: ['borrow'] as const,
}

export function useApiKeys() {
  return useInfiniteQuery({
    queryKey: settingsKeys.apiKeys,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/me/api-keys', {
          params: { query: { limit: PAGE_SIZE, cursor: pageParam } },
        })
      ),
    ...cursorPages,
  })
}

export function useFriends() {
  return useInfiniteQuery({
    queryKey: settingsKeys.friendList,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/friends', {
          params: { query: { limit: PAGE_SIZE, cursor: pageParam } },
        })
      ),
    ...cursorPages,
  })
}

export function useFriendRequests(direction: RequestDirection) {
  return useInfiniteQuery({
    queryKey: settingsKeys.friendRequestList(direction),
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/friend-requests', {
          params: {
            query: { direction, limit: PAGE_SIZE, cursor: pageParam },
          },
        })
      ),
    ...cursorPages,
  })
}

export function useGroups() {
  return useInfiniteQuery({
    queryKey: settingsKeys.groupList,
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/groups', {
          params: { query: { limit: PAGE_SIZE, cursor: pageParam } },
        })
      ),
    ...cursorPages,
  })
}

export function useGroup(groupId: string) {
  return useQuery({
    queryKey: settingsKeys.group(groupId),
    queryFn: () =>
      unwrap(api.GET('/groups/{groupId}', { params: { path: { groupId } } })),
  })
}

export function useGroupMembers(groupId: string) {
  return useInfiniteQuery({
    queryKey: settingsKeys.members(groupId),
    queryFn: ({ pageParam }) =>
      unwrap(
        api.GET('/groups/{groupId}/members', {
          params: {
            path: { groupId },
            query: { limit: PAGE_SIZE, cursor: pageParam },
          },
        })
      ),
    ...cursorPages,
  })
}

type PasswordChange = {
  current_password: string
  new_password: string
}

// The current session survives both calls, so nothing cached is stale.
export function useLogoutOtherSessions() {
  return useMutation({
    mutationFn: () =>
      unwrap(api.POST('/auth/logout-all', { body: { keep_current: true } })),
  })
}

// gcTime 0 drops the passwords held in the mutation variables on unmount.
export function useChangePassword() {
  return useMutation({
    gcTime: 0,
    mutationFn: (body: PasswordChange) =>
      unwrap(api.POST('/me/password', { body })),
  })
}

// The secret lives only in this mutation's state: gcTime 0 drops it from the
// mutation cache as soon as the dialog resets the observer.
export function useCreateApiKey() {
  const queryClient = useQueryClient()
  return useMutation({
    gcTime: 0,
    mutationFn: (name: string) =>
      unwrap(api.POST('/me/api-keys', { body: { name } })),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: settingsKeys.apiKeys }),
  })
}

export function useRevokeApiKey() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (keyId: string) =>
      removeOrGone(
        api.DELETE('/me/api-keys/{keyId}', { params: { path: { keyId } } })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: settingsKeys.apiKeys })
      ),
  })
}

export function useRemoveFriend() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (userId: string) =>
      removeOrGone(
        api.DELETE('/friends/{userId}', { params: { path: { userId } } })
      ),
    // The server revokes shares too, so every page's data may be stale.
    onSuccess: () => queryClient.invalidateQueries(),
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: settingsKeys.friends })
    },
  })
}

export function useSendFriendRequest() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (handle: string) =>
      unwrap(api.POST('/friend-requests', { body: { handle } })),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: settingsKeys.friendRequestList('outgoing'),
      }),
  })
}

export function useRespondFriendRequest() {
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
        api.POST('/friend-requests/{requestId}/{decision}', {
          params: { path: { requestId, decision } },
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        Promise.all([
          queryClient.invalidateQueries({
            queryKey: settingsKeys.friendRequests,
          }),
          queryClient.invalidateQueries({ queryKey: settingsKeys.friends }),
          queryClient.invalidateQueries({ queryKey: settingsKeys.borrow }),
        ])
      ),
  })
}

export function useCreateGroup() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: GroupWrite) => unwrap(api.POST('/groups', { body })),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: settingsKeys.groups }),
  })
}

export function useUpdateGroup(groupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: GroupWrite) =>
      unwrap(
        api.PATCH('/groups/{groupId}', { params: { path: { groupId } }, body })
      ),
    // Settled, not success: after a 403 the cached my_role is stale too.
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: settingsKeys.groups })
      ),
  })
}

export function useAddGroupMember(groupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (userId: string) =>
      unwrap(
        api.POST('/groups/{groupId}/members', {
          params: { path: { groupId } },
          body: { user_id: userId },
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(
        error,
        queryClient.invalidateQueries({ queryKey: settingsKeys.groups })
      ),
  })
}

export function useRemoveGroupMember(groupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ userId }: { userId: string; leaving: boolean }) =>
      removeOrGone(
        api.DELETE('/groups/{groupId}/members/{userId}', {
          params: { path: { groupId, userId } },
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
              queryClient.invalidateQueries({ queryKey: settingsKeys.groups }),
              queryClient.invalidateQueries({ queryKey: settingsKeys.borrow }),
            ])
      ),
  })
}
