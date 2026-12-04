import { useQuery } from '@tanstack/solid-query'
import { meQueryOptions } from '@/lib/session'

export function useMe() {
  return useQuery(() => meQueryOptions)
}
