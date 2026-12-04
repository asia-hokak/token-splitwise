import { For, Match, type ParentProps, Switch } from 'solid-js'
import { Navigate, useLocation } from '@solidjs/router'
import { useQuery } from '@tanstack/solid-query'
import { AuthLayout } from '@/components/auth-layout'
import { ErrorState } from '@/components/states'
import { isUnauthorized } from '@/lib/api'
import { errorMessage } from '@/lib/errors'
import { authHref, meQueryOptions } from '@/lib/session'
import { AppShell } from './app-shell'

const rows = [
  ['w-40', 'w-24'],
  ['w-28', 'w-32'],
  ['w-52', 'w-20'],
]

// React's session check: three skeleton list rows under a spoken label.
function SessionPending() {
  return (
    <AuthLayout>
      <div role='status'>
        <span class='sr-only'>Checking your session…</span>
        <div aria-hidden='true' class='divide-y divide-v2-border-border-muted'>
          <For each={rows}>
            {([title, meta]) => (
              <div class='flex min-h-10 flex-col justify-center gap-1.5 py-1.5'>
                <div
                  class={`h-3 animate-pulse rounded-[4px] bg-v2-background-bg-layer-02 ${title}`}
                />
                <div
                  class={`h-2.5 animate-pulse rounded-[4px] bg-v2-background-bg-layer-02 ${meta}`}
                />
              </div>
            )}
          </For>
        </div>
      </div>
    </AuthLayout>
  )
}

// The guard for every signed-in page. Once the user is known the shell stays
// up: a later 401 is the session-expiry hook's to handle.
export function SignedIn(props: ParentProps) {
  const me = useQuery(() => meQueryOptions)
  const location = useLocation()

  return (
    <Switch fallback={<SessionPending />}>
      <Match when={me.data}>
        <AppShell>{props.children}</AppShell>
      </Match>
      <Match when={me.isError && isUnauthorized(me.error)}>
        <Navigate
          href={authHref(
            '/sign-in',
            location.pathname + location.search + location.hash
          )}
        />
      </Match>
      <Match when={me.isError}>
        <AuthLayout>
          <ErrorState
            title='We could not check your session.'
            description={errorMessage(me.error)}
            retrying={me.isFetching}
            onRetry={() => void me.refetch()}
          />
        </AuthLayout>
      </Match>
    </Switch>
  )
}
