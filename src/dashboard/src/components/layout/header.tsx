import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import { SidebarTrigger, useSidebar } from '@/components/ui/sidebar'

type HeaderProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
}

export function Header({ className, fixed, children, ...props }: HeaderProps) {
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

  const scrolled = fixed && offset > 10

  return (
    <header
      className={cn(
        'z-50 h-16',
        fixed && 'sticky top-0 w-[inherit]',
        scrolled ? 'shadow' : 'shadow-none',
        className
      )}
      {...props}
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
      </div>
    </header>
  )
}
