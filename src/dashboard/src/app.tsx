import { ErrorBoundary, type ParentProps, lazy } from 'solid-js'
import { Navigate, Route, Router } from '@solidjs/router'
import { QueryClientProvider } from '@tanstack/solid-query'
import { SignIn } from '@/features/auth/sign-in'
import { SignUp } from '@/features/auth/sign-up'
import { setNotifier } from '@/lib/notify'
import { createQueryClient } from '@/lib/query-client'
import { NotFound } from '@/shell/not-found'
import { showNotification } from '@/shell/notifier'
import { BarePageError } from '@/shell/page-error'
import { SignedIn } from '@/shell/signed-in'
import { ThemeProvider } from '@/theme/theme'
import { DialogProvider } from '@/vendor/opencode-ui/src/context/dialog'
import { Toast } from '@/vendor/opencode-ui/src/feedback/toast/toast'

const queryClient = createQueryClient()

// Above every route, so the sign-in pages' notifications show too.
function Root(props: ParentProps) {
  setNotifier(showNotification)
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <DialogProvider>
          <ErrorBoundary fallback={BarePageError}>
            {props.children}
          </ErrorBoundary>
          <Toast.Region />
        </DialogProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}

// One route per page folder under src/pages; each page owns its folder.
export function App() {
  return (
    <Router root={Root}>
      <Route path='/sign-in' component={SignIn} />
      <Route path='/sign-up' component={SignUp} />
      <Route path='/' component={SignedIn}>
        <Route path='/' component={() => <Navigate href='/borrow' />} />
        <Route
          path='/borrow'
          component={lazy(() => import('@/pages/borrow'))}
        />
        <Route path='/lend' component={lazy(() => import('@/pages/lend'))} />
        <Route
          path='/splitwise'
          component={lazy(() => import('@/pages/splitwise'))}
        />
        <Route
          path='/notifications'
          component={lazy(() => import('@/pages/notifications'))}
        />
        <Route
          path='/settings'
          component={lazy(() => import('@/pages/settings'))}
        />
        <Route path='*404' component={NotFound} />
      </Route>
    </Router>
  )
}
