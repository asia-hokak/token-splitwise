import { Outlet } from '@tanstack/react-router'
import { cn } from '@/lib/utils'
import { useEventStream } from '@/hooks/use-event-stream'
import { useSessionExpiryRedirect } from '@/hooks/use-session-expiry'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { SkipToMain } from '@/components/skip-to-main'
import { AppSidebar } from './app-sidebar'

export function AppShell() {
  useSessionExpiryRedirect()
  useEventStream()

  return (
    <SidebarProvider>
      <SkipToMain />
      <AppSidebar />
      <SidebarInset
        className={cn(
          '@container/content',
          'has-data-[layout=fixed]:h-svh',
          'peer-data-[variant=inset]:has-data-[layout=fixed]:h-[calc(100svh-(var(--spacing)*4))]'
        )}
      >
        <Outlet />
      </SidebarInset>
    </SidebarProvider>
  )
}
