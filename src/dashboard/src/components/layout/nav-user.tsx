import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { unwrap } from '@token-splitwise/sdk'
import { ChevronsUpDown, LogOut } from 'lucide-react'
import { toast } from 'sonner'
import { api, isUnauthorized } from '@/lib/api'
import { useMe } from '@/hooks/use-me'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { errorMessage } from '@/components/paged-section'

export function NavUser() {
  const { data: user } = useMe()
  const { isMobile } = useSidebar()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [signingOut, setSigningOut] = useState(false)

  if (!user) return null

  async function signOut() {
    setSigningOut(true)
    try {
      await unwrap(api.POST('/auth/logout'))
    } catch (error) {
      // 401: the session is already gone, which is what signing out wants.
      if (!isUnauthorized(error)) {
        setSigningOut(false)
        toast.error('We could not sign you out.', {
          description: errorMessage(error),
        })
        return
      }
    }
    // Cleared after leaving the shell, so its mounted queries do not refetch.
    await navigate({ to: '/sign-in' })
    queryClient.clear()
  }

  const initial = user.display_name.trim().charAt(0).toUpperCase() || '?'

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size='lg'
              className='data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground'
            >
              <div
                aria-hidden
                className='flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-accent font-semibold text-sidebar-accent-foreground'
              >
                {initial}
              </div>
              <div className='grid flex-1 text-start text-sm leading-tight'>
                <span className='truncate font-semibold'>
                  {user.display_name}
                </span>
                <span className='truncate text-xs text-muted-foreground'>
                  @{user.handle}
                </span>
              </div>
              <ChevronsUpDown className='ms-auto size-4' aria-hidden />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className='w-(--radix-dropdown-menu-trigger-width) min-w-56'
            side={isMobile ? 'bottom' : 'right'}
            align='end'
            sideOffset={4}
          >
            <DropdownMenuLabel className='grid text-sm leading-tight font-normal'>
              <span className='truncate font-semibold'>
                {user.display_name}
              </span>
              <span className='truncate text-xs text-muted-foreground'>
                @{user.handle}
              </span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={signingOut}
              onSelect={() => void signOut()}
            >
              <LogOut aria-hidden />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
