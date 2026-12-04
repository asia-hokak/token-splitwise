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
        {/* Bottom-right toasts covered right-aligned row actions. The offsets
            are sonner's default gaps (24 and 16 px) below the 64 px header. */}
        <Toaster
          position='top-center'
          offset={{ top: 88 }}
          mobileOffset={{ top: 80 }}
        />
      </Suspense>
    </ThemeProvider>
  )
}
