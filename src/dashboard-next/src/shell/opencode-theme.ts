import { createEffect, onCleanup } from 'solid-js'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/solid-query'
import { unwrap } from '@token-splitwise/sdk'
import { api } from '@/lib/api'
import { openCodeThemeId, useTheme } from '@/theme/theme'

export const preferencesQueryOptions = queryOptions({
  queryKey: ['me', 'preferences'],
  queryFn: () => unwrap(api.GET('/me/preferences')),
  // OpenCode changes its theme in another window, so coming back is the cue
  // to look again even inside staleTime.
  refetchOnWindowFocus: 'always',
})

// Follows the theme the OpenCode plugin last reported. A failed read keeps
// the local theme and says nothing: theming is not worth an error toast.
export function useOpenCodeTheme() {
  const theme = useTheme()
  const queryClient = useQueryClient()
  const preferences = useQuery(() => preferencesQueryOptions)

  // TanStack refetches on visibilitychange only, which alt-tabbing back to a
  // window that stayed visible never fires.
  const onFocus = () =>
    void queryClient.refetchQueries(
      { queryKey: preferencesQueryOptions.queryKey, exact: true },
      { cancelRefetch: false }
    )
  window.addEventListener('focus', onFocus)
  onCleanup(() => window.removeEventListener('focus', onFocus))

  createEffect(() => {
    const data = preferences.data
    if (!data) return
    const palette =
      data.theme === null ? null : openCodeThemeId(data.theme, data.source)
    theme.setOpenCode({
      palette,
      mode: data.mode,
      themeAvailable: data.theme === null || palette !== null,
    })
  })
}
