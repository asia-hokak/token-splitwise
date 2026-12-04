import { createResource } from 'solid-js'
import { useNavigate, useSearchParams } from '@solidjs/router'
import { useQueryClient } from '@tanstack/solid-query'
import { currentUser, meQueryOptions, safeRedirect } from '@/lib/session'
import { useTheme } from '@/theme/theme'

// What the sign-in and sign-up pages share. Every route to another account
// passes through them, so they drop the theme followed from OpenCode: whoever
// signs in next may not be whoever OpenCode reported for. Called while the
// page builds, so it never paints in the old theme.
export function useAuthPage() {
  const [search] = useSearchParams<{ redirect?: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  useTheme().setOpenCode({ palette: null, mode: null, themeAvailable: true })

  const redirect = () => safeRedirect(search.redirect)
  // Someone already signed in is sent on; the form shows once that is known.
  const [checked] = createResource(async () => {
    const user = await currentUser()
    if (!user) return true
    queryClient.setQueryData(meQueryOptions.queryKey, user)
    navigate(redirect() ?? '/', { replace: true })
    return false
  })

  return { redirect, ready: () => checked() === true }
}
