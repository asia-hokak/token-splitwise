import { useEffect } from 'react'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { openCodeTheme } from '@/lib/opencode-theme'
import { useTheme } from '@/components/theme-provider'

export const preferencesQueryOptions = queryOptions({
  queryKey: ['me', 'preferences'],
  queryFn: () => unwrap(api.GET('/me/preferences')),
  // OpenCode changes its theme in another window, so coming back is the cue to
  // look again even inside staleTime.
  refetchOnWindowFocus: 'always',
})

// A failed read keeps the local theme and says nothing: theming is not worth
// an error toast.
export function useOpenCodeTheme() {
  const { data } = useQuery(preferencesQueryOptions)
  const { setOpenCode } = useTheme()
  const queryClient = useQueryClient()

  // TanStack refetches on visibilitychange only, which alt-tabbing back to a
  // window that stayed visible never fires. cancelRefetch: false joins a fetch
  // already in flight, so focus and visibilitychange together make one request.
  useEffect(() => {
    const onFocus = () =>
      void queryClient.refetchQueries(
        { queryKey: preferencesQueryOptions.queryKey, exact: true },
        { cancelRefetch: false }
      )
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [queryClient])

  useEffect(() => {
    if (data) setOpenCode(openCodeTheme(data))
  }, [data, setOpenCode])
}
