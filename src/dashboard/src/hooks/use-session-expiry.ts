import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { toast } from 'sonner'
import {
  isInsecureOrigin,
  isUnauthorized,
  sessionExpiredMessage,
} from '@/lib/api'

// Mounted only inside the signed-in shell, so a wrong password on the sign-in
// form is never mistaken for an expired session.
export function useSessionExpiryRedirect() {
  const queryClient = useQueryClient()
  const router = useRouter()

  useEffect(() => {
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
      if (!isInsecureOrigin()) toast.error(sessionExpiredMessage)
      // Cleared after leaving the shell: clearing first would make its
      // mounted queries refetch and fail again.
      void router
        .navigate({
          to: '/sign-in',
          search: { redirect: router.state.location.href },
        })
        .then(() => queryClient.clear())
    }
    const unsubscribeQueries = queryClient.getQueryCache().subscribe(onEvent)
    const unsubscribeMutations = queryClient
      .getMutationCache()
      .subscribe(onEvent)
    return () => {
      unsubscribeQueries()
      unsubscribeMutations()
    }
  }, [queryClient, router])
}
