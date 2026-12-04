import { onCleanup } from 'solid-js'
import { useLocation, useNavigate } from '@solidjs/router'
import { useQueryClient } from '@tanstack/solid-query'
import {
  isInsecureOrigin,
  isUnauthorized,
  sessionExpiredMessage,
} from '@/lib/api'
import { authHref } from '@/lib/session'
import { showToast } from '@/vendor/opencode-ui/src/feedback/toast/toast'

// Mounted only inside the signed-in shell, so a wrong password on the sign-in
// form is never mistaken for an expired session.
export function useSessionExpiryRedirect() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  let redirected = false

  const onEvent = (event: {
    type: string
    action?: { type: string; error?: unknown }
  }) => {
    if (redirected || event.type !== 'updated') return
    if (event.action?.type !== 'error') return
    if (!isUnauthorized(event.action.error)) return
    redirected = true
    // On plain http there never was a session; the sign-in page says why.
    if (!isInsecureOrigin())
      showToast({ variant: 'error', description: sessionExpiredMessage })
    navigate(
      authHref('/sign-in', location.pathname + location.search + location.hash)
    )
    // Cleared after leaving the shell: clearing first would make its mounted
    // queries refetch and fail again.
    queueMicrotask(() => queryClient.clear())
  }
  const unsubscribeQueries = queryClient.getQueryCache().subscribe(onEvent)
  const unsubscribeMutations = queryClient.getMutationCache().subscribe(onEvent)
  onCleanup(() => {
    unsubscribeQueries()
    unsubscribeMutations()
  })
}
