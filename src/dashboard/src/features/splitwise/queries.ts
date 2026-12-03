import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { fetchAllPages } from '@/lib/fetch-all-pages'

export type BalanceEntry = components['schemas']['BalanceEntry']
export type Expense = components['schemas']['Expense']
export type UsageEvent = components['schemas']['UsageEvent']
export type Settlement = components['schemas']['Settlement']
export type SettlementCreate = components['schemas']['SettlementCreate']
export type UserRef = components['schemas']['UserRef']
export type UsageRole = 'any' | 'borrower' | 'lender'
export type SettlementDecision = 'confirm' | 'reject'

export type ExpenseFilter =
  { type: 'all' } | { type: 'user'; id: string } | { type: 'group'; id: string }

const LOOKUP_SIZE = 100

const nextCursor = (page: { next_cursor?: string | null }) =>
  page.next_cursor ?? undefined

export function useBalances() {
  return useQuery({
    queryKey: ['balances'],
    queryFn: ({ signal }) => unwrap(api.GET('/balances', { signal })),
  })
}

export function useExpenses(filter: ExpenseFilter) {
  return useInfiniteQuery({
    queryKey: ['expenses', filter],
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/expenses', {
          params: {
            query: {
              cursor: pageParam,
              counterparty_id: filter.type === 'user' ? filter.id : undefined,
              group_id: filter.type === 'group' ? filter.id : undefined,
            },
          },
          signal,
        })
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextCursor,
  })
}

export function useUsage(role: UsageRole) {
  return useInfiniteQuery({
    queryKey: ['usage', { role }],
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/usage', {
          params: { query: { role, cursor: pageParam } },
          signal,
        })
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextCursor,
  })
}

export function useSettlements() {
  return useInfiniteQuery({
    queryKey: ['settlements'],
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/settlements', {
          params: { query: { cursor: pageParam } },
          signal,
        })
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextCursor,
  })
}

export function useFriendOptions() {
  return useQuery({
    queryKey: ['friends', 'options'],
    queryFn: ({ signal }) =>
      fetchAllPages((cursor) =>
        unwrap(
          api.GET('/friends', {
            params: { query: { limit: LOOKUP_SIZE, cursor } },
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
            params: { query: { limit: LOOKUP_SIZE, cursor } },
            signal,
          })
        )
      ),
  })
}

function useInvalidateLedger() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      ['balances', 'expenses', 'settlements'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [key] })
      )
    )
}

export function useCreateSettlement() {
  const invalidateLedger = useInvalidateLedger()
  return useMutation({
    mutationFn: ({
      body,
      idempotencyKey,
    }: {
      body: SettlementCreate
      idempotencyKey: string
    }) =>
      unwrap(
        api.POST('/settlements', {
          params: { header: { 'Idempotency-Key': idempotencyKey } },
          body,
        })
      ),
    onSettled: invalidateLedger,
  })
}

export function useRespondSettlement() {
  const invalidateLedger = useInvalidateLedger()
  return useMutation({
    mutationFn: ({
      settlementId,
      decision,
    }: {
      settlementId: string
      decision: SettlementDecision
    }) =>
      unwrap(
        api.POST('/settlements/{settlementId}/{decision}', {
          params: { path: { settlementId, decision } },
        })
      ),
    onSettled: invalidateLedger,
  })
}

export function nameFor(user: UserRef, meId: string | undefined) {
  return user.id === meId ? 'You' : user.display_name
}
