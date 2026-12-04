import { useEffect, useRef } from 'react'
import { SidebarTrigger, useSidebar } from '@/components/ui/sidebar'
import { CommandPalette } from '@/components/command-palette'

type HeaderProps = {
  title?: string
  children?: React.ReactNode
}

export function Header({ title, children }: HeaderProps) {
  // The mobile sidebar is a Sheet with no SheetTrigger, so Radix cannot
  // return focus to this button when it closes.
  const { openMobile } = useSidebar()
  const trigger = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(openMobile)
  useEffect(() => {
    if (wasOpen.current && !openMobile) trigger.current?.focus()
    wasOpen.current = openMobile
  }, [openMobile])

  return (
    <header className='sticky top-0 z-50 flex h-12 shrink-0 items-center gap-2 rounded-t-[inherit] border-b bg-background px-4'>
      <SidebarTrigger ref={trigger} />
      <div className='min-w-0 flex-1'>
        {title && <h1 className='truncate text-base font-semibold'>{title}</h1>}
      </div>
      {children}
      <CommandPalette />
    </header>
  )
}
