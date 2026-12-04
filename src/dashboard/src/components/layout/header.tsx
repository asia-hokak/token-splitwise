import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger, useSidebar } from '@/components/ui/sidebar'
import { CommandPalette } from '@/components/command-palette'

export function Header({ children }: { children: React.ReactNode }) {
  const [offset, setOffset] = useState(0)

  useEffect(() => {
    const onScroll = () => setOffset(document.documentElement.scrollTop)
    document.addEventListener('scroll', onScroll, { passive: true })
    return () => document.removeEventListener('scroll', onScroll)
  }, [])

  // The mobile sidebar is a Sheet with no SheetTrigger, so Radix cannot
  // return focus to this button when it closes.
  const { openMobile } = useSidebar()
  const trigger = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(openMobile)
  useEffect(() => {
    if (wasOpen.current && !openMobile) trigger.current?.focus()
    wasOpen.current = openMobile
  }, [openMobile])

  const scrolled = offset > 10

  return (
    <header
      className={cn(
        'sticky top-0 z-50 h-16 w-[inherit]',
        scrolled ? 'shadow' : 'shadow-none'
      )}
    >
      <div
        className={cn(
          'relative flex h-full items-center gap-3 p-4 sm:gap-4',
          scrolled &&
            'after:absolute after:inset-0 after:-z-10 after:bg-background/20 after:backdrop-blur-lg'
        )}
      >
        <SidebarTrigger
          ref={trigger}
          variant='outline'
          className='max-md:scale-125'
        />
        <Separator orientation='vertical' className='h-6' />
        {children}
        <CommandPalette />
      </div>
    </header>
  )
}
