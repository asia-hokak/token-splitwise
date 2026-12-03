import { Outlet } from '@tanstack/react-router'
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
      <SidebarInset className='@container/content'>
        <Outlet />
      </SidebarInset>
    </SidebarProvider>
  )
}
