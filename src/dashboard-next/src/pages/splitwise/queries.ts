import { useMutation, useQuery, useQueryClient } from '@tanstack/solid-query'
import { type components, unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { usePagedQuery } from '@/lib/paging'
import { awaitRefreshOnSuccess } from '@/lib/query-client'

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

export function useBalances() {
  return useQuery(() => ({
    queryKey: ['balances'],
    queryFn: ({ signal }) => unwrap(api.GET('/balances', { signal })),
  }))
}

export function useExpenses(filter: () => ExpenseFilter) {
  return usePagedQuery(() => {
    const current = filter()
    return {
      queryKey: ['expenses', current],
      fetchPage: ({ cursor, limit, signal }) =>
        unwrap(
          api.GET('/expenses', {
            params: {
              query: {
                cursor,
                limit,
                counterparty_id:
                  current.type === 'user' ? current.id : undefined,
                group_id: current.type === 'group' ? current.id : undefined,
              },
            },
            signal,
          })
        ),
    }
  })
}

export function useUsage(role: () => UsageRole) {
  return usePagedQuery(() => {
    const current = role()
    return {
      queryKey: ['usage', { role: current }],
      fetchPage: ({ cursor, limit, signal }) =>
        unwrap(
          api.GET('/usage', {
            params: { query: { role: current, cursor, limit } },
            signal,
          })
        ),
    }
  })
}

export function useSettlements() {
  return usePagedQuery(() => ({
    queryKey: ['settlements'],
    fetchPage: ({ cursor, limit, signal }) =>
      unwrap(
        api.GET('/settlements', {
          params: { query: { cursor, limit } },
          signal,
        })
      ),
  }))
}

// Friend.net is ledger-derived, so the Friends list moves with the balances.
function useInvalidateLedger() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all(
      ['balances', 'expenses', 'settlements', 'friends'].map((key) =>
        queryClient.invalidateQueries({ queryKey: [key] })
      )
    )
}

export function useCreateSettlement() {
  const invalidateLedger = useInvalidateLedger()
  return useMutation(() => ({
    mutationFn: (variables: {
      body: SettlementCreate
      idempotencyKey: string
    }) =>
      unwrap(
        api.POST('/settlements', {
          params: { header: { 'Idempotency-Key': variables.idempotencyKey } },
          body: variables.body,
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(error, invalidateLedger()),
  }))
}

export function useRespondSettlement() {
  const invalidateLedger = useInvalidateLedger()
  return useMutation(() => ({
    mutationFn: (variables: {
      settlementId: string
      decision: SettlementDecision
    }) =>
      unwrap(
        api.POST('/settlements/{settlementId}/{decision}', {
          params: { path: variables },
        })
      ),
    onSettled: (_data, error) =>
      awaitRefreshOnSuccess(error, invalidateLedger()),
  }))
}

export function nameFor(user: UserRef, meId: string | undefined) {
  return user.id === meId ? 'You' : user.display_name
}
