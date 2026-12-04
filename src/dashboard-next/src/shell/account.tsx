import { Show, createSignal } from 'solid-js'
import { useNavigate } from '@solidjs/router'
import { useQuery, useQueryClient } from '@tanstack/solid-query'
import { unwrap } from '@token-splitwise/sdk'
import { errorMessage } from '@/components/states'
import { api, isUnauthorized } from '@/lib/api'
import { meQueryOptions } from '@/lib/session'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { Popover } from '@/vendor/opencode-ui/src/components/popover'
import { showToast } from '@/vendor/opencode-ui/src/feedback/toast/toast'

export function AccountMenu() {
  const me = useQuery(() => meQueryOptions)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [signingOut, setSigningOut] = createSignal(false)

  async function signOut() {
    setSigningOut(true)
    try {
      await unwrap(api.POST('/auth/logout'))
    } catch (error) {
      // 401: the session is already gone, which is what signing out wants.
      if (!isUnauthorized(error)) {
        setSigningOut(false)
        showToast({
          variant: 'error',
          title: 'We could not sign you out.',
          description: errorMessage(error),
        })
        return
      }
    }
    // Cleared after leaving the shell, so its mounted queries do not refetch.
    navigate('/sign-in')
    queueMicrotask(() => queryClient.clear())
  }

  return (
    <Show when={me.data}>
      {(user) => (
        <Popover
          placement='top-start'
          triggerAs='button'
          triggerProps={{
            type: 'button',
            'aria-label': `Account: ${user().display_name}`,
            class:
              'flex w-full min-w-0 items-center gap-2 rounded-[6px] p-2 text-start hover:bg-v2-overlay-simple-overlay-hover',
          }}
          trigger={
            <>
              <span
                aria-hidden='true'
                class='flex size-7 shrink-0 items-center justify-center rounded-full bg-v2-background-bg-layer-02 text-[12px] font-medium text-v2-text-text-base'
              >
                {user().display_name.trim().charAt(0).toUpperCase() || '?'}
              </span>
              <span class='flex min-w-0 flex-col'>
                <span class='truncate text-[13px] font-medium text-v2-text-text-base'>
                  {user().display_name}
                </span>
                <span class='truncate text-[12px] text-v2-text-text-muted'>
                  @{user().handle}
                </span>
              </span>
            </>
          }
          title={user().display_name}
          description={`@${user().handle}`}
        >
          <Button
            variant={signingOut() ? 'loading' : 'neutral'}
            disabled={signingOut()}
            onClick={() => void signOut()}
          >
            Sign out
          </Button>
        </Popover>
      )}
    </Show>
  )
}
