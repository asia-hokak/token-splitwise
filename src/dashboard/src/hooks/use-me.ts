import { useQuery } from '@tanstack/react-query'
import { meQueryOptions } from '@/lib/session'

export function useMe() {
  return useQuery(meQueryOptions)
}
