import { useEffect, useRef } from 'react'
import { Link } from '@tanstack/react-router'
import { Coins } from 'lucide-react'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from '@/components/ui/sidebar'
import { navGroups } from './data/sidebar-data'
import { NavGroup } from './nav-group'
import { NavUser } from './nav-user'

export function AppSidebar() {
  const navRef = useRef<HTMLElement>(null)
  const { isMobile, openMobile } = useSidebar()

  // Radix's sheet auto-focus skips links, so it would land on the user menu.
  // It focuses in an effect after its container mounts; the frame runs after.
  useEffect(() => {
    if (!isMobile || !openMobile) return
    const frame = requestAnimationFrame(() => {
      const nav = navRef.current
      const link =
        nav?.querySelector<HTMLElement>('a[aria-current="page"]') ??
        nav?.querySelector<HTMLElement>('a')
      link?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [isMobile, openMobile])

  return (
    <Sidebar collapsible='icon' variant='inset'>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              className='font-semibold group-data-[collapsible=icon]:p-1.5!'
            >
              <Link to='/'>
                <span className='flex size-5 shrink-0 items-center justify-center rounded-sm bg-sidebar-primary text-sidebar-primary-foreground'>
                  <Coins className='size-3.5' aria-hidden />
                </span>
                <span>Token Splitwise</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <nav ref={navRef} aria-label='Primary'>
          {navGroups.map((group) => (
            <NavGroup key={group.title} {...group} />
          ))}
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <NavUser />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
