import { Match, type ParentProps, Switch } from 'solid-js'
import { Navigate, useLocation } from '@solidjs/router'
import { useQuery } from '@tanstack/solid-query'
import { AuthLayout } from '@/components/auth-layout'
import { ErrorState, LoadingState } from '@/components/states'
import { isUnauthorized } from '@/lib/api'
import { errorMessage } from '@/lib/errors'
import { authHref, meQueryOptions } from '@/lib/session'
import { AppShell } from './app-shell'

// The guard for every signed-in page. Once the user is known the shell stays
// up: a later 401 is the session-expiry hook's to handle.
export function SignedIn(props: ParentProps) {
  const me = useQuery(() => meQueryOptions)
  const location = useLocation()

  return (
    <Switch
      fallback={
        <AuthLayout>
          <LoadingState label='Checking your session…' />
        </AuthLayout>
      }
    >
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
