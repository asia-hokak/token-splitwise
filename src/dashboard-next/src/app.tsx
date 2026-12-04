import { type ParentProps, lazy } from 'solid-js'
import { Navigate, Route, Router } from '@solidjs/router'
import { QueryClientProvider } from '@tanstack/solid-query'
import { SignIn } from '@/features/auth/sign-in'
import { SignUp } from '@/features/auth/sign-up'
import { createQueryClient } from '@/lib/query-client'
import { NotFound } from '@/shell/not-found'
import { SignedIn } from '@/shell/signed-in'
import { ThemeProvider } from '@/theme/theme'
import { DialogProvider } from '@/vendor/opencode-ui/src/context/dialog'
import { Toast } from '@/vendor/opencode-ui/src/feedback/toast/toast'

const queryClient = createQueryClient()

function Root(props: ParentProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <DialogProvider>
          {props.children}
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
