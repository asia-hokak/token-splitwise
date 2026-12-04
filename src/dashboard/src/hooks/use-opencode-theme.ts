import { useEffect } from 'react'
import { queryOptions, useQuery } from '@tanstack/react-query'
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

  useEffect(() => {
    if (data) setOpenCode(openCodeTheme(data))
  }, [data, setOpenCode])
}
