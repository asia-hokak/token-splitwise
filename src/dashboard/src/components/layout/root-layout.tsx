import { Suspense, lazy } from 'react'
import { Outlet } from '@tanstack/react-router'
import { ThemeProvider } from '@/components/theme-provider'

// Sonner replays toasts raised before it mounts, so it can load after first
// paint and stay out of the entry chunk.
const Toaster = lazy(() =>
  import('@/components/ui/sonner').then((m) => ({ default: m.Toaster }))
)

// Sonner stretches toasts edge to edge on phones; these side offsets keep
// them at the 320 px desktop width, but at least 16 px from either edge.
const MOBILE_SIDE = 'max(16px, calc(50% - 160px))'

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
          mobileOffset={{ top: 80, left: MOBILE_SIDE, right: MOBILE_SIDE }}
        />
      </Suspense>
    </ThemeProvider>
  )
}
