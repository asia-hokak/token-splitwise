import { Link, useLocation } from '@tanstack/react-router'
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import type { NavGroup as NavGroupProps } from './types'

export function NavGroup({ title, items }: NavGroupProps) {
  const pathname = useLocation({ select: (location) => location.pathname })
  const { isMobile, setOpenMobile } = useSidebar()

  return (
    <SidebarGroup>
      <SidebarGroupLabel className='text-muted-foreground'>
        {title}
      </SidebarGroupLabel>
      <SidebarMenu>
        {items.map((item) => {
          const active = pathname === item.url
          return (
            <SidebarMenuItem key={item.url}>
              {/* A tooltip, even hidden, opens on focus and eats the first
                  Escape meant for the mobile sheet. */}
              <SidebarMenuButton
                asChild
                isActive={active}
                tooltip={isMobile ? undefined : item.title}
              >
                <Link
                  to={item.url}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setOpenMobile(false)}
                >
                  <item.icon aria-hidden />
                  <span>{item.title}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )
        })}
      </SidebarMenu>
    </SidebarGroup>
  )
}
