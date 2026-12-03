import { Suspense, lazy } from 'react'
import { Outlet } from '@tanstack/react-router'
import { ThemeProvider } from '@/components/theme-provider'

// Sonner replays toasts raised before it mounts, so it can load after first
// paint and stay out of the entry chunk.
const Toaster = lazy(() =>
  import('@/components/ui/sonner').then((m) => ({ default: m.Toaster }))
)

export function RootLayout() {
  return (
    <ThemeProvider>
      <Outlet />
      <Suspense fallback={null}>
        <Toaster />
      </Suspense>
    </ThemeProvider>
  )
}
