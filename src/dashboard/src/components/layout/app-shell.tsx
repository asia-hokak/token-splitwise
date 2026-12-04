import { Outlet } from '@tanstack/react-router'
import { useEventStream } from '@/hooks/use-event-stream'
import { useGlobalShortcuts } from '@/hooks/use-global-shortcuts'
import { useSessionExpiryRedirect } from '@/hooks/use-session-expiry'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { SkipToMain } from '@/components/skip-to-main'
import { AppSidebar } from './app-sidebar'

export function AppShell() {
  useSessionExpiryRedirect()
  useEventStream()
  useGlobalShortcuts()

  return (
    <SidebarProvider>
      <SkipToMain />
      <AppSidebar />
      <SidebarInset className='@container/content'>
        <Outlet />
      </SidebarInset>
    </SidebarProvider>
  )
}
