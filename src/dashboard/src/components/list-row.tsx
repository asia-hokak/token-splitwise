import { useRef } from 'react'
import { Ellipsis } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export function RowList({
  label,
  children,
  ref,
  tabIndex,
}: {
  label: string
  children: React.ReactNode
  ref?: React.Ref<HTMLUListElement>
  tabIndex?: number
}) {
  return (
    <ul ref={ref} tabIndex={tabIndex} aria-label={label} className='divide-y'>
      {children}
    </ul>
  )
}

type RowMenuItem = {
  label: string
  onSelect: () => void
  disabled?: boolean
  destructive?: boolean
}

type ListRowProps = {
  title: string
  subject?: string
  titleId?: string
  titleClassName?: string
  meta?: React.ReactNode
  status?: React.ReactNode
  action?: React.ReactNode
  menu?: RowMenuItem[]
}

export function ListRow({
  title,
  subject = title,
  titleId,
  titleClassName,
  meta,
  status,
  action,
  menu = [],
}: ListRowProps) {
  const trigger = useRef<HTMLButtonElement>(null)
  const chosen = useRef<(() => void) | null>(null)

  // Act only once the menu has closed and focus is back on the trigger, so a
  // dialog the action opens returns focus there instead of to a dead item.
  const runChosen = (event: Event) => {
    const run = chosen.current
    chosen.current = null
    if (!run) return
    event.preventDefault()
    trigger.current?.focus()
    run()
  }

  return (
    <li className='flex min-h-10 items-start gap-2 py-1 sm:items-center'>
      <div className='flex min-w-0 flex-1 flex-col gap-x-4 gap-y-1 py-1.5 sm:flex-row sm:items-center sm:py-0'>
        <div className='flex min-w-0 flex-1 flex-col sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-2'>
          <span
            id={titleId}
            className={cn('font-medium wrap-anywhere', titleClassName)}
          >
            {title}
          </span>
          {meta && (
            <span className='text-xs wrap-anywhere text-muted-foreground'>
              {meta}
            </span>
          )}
        </div>
        {(status || action) && (
          <div className='flex flex-wrap items-center gap-x-3 gap-y-1'>
            {status}
            {action}
          </div>
        )}
      </div>
      {menu.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              ref={trigger}
              variant='ghost'
              size='icon-sm'
              aria-label={`More actions for ${subject}`}
            >
              <Ellipsis aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align='end' onCloseAutoFocus={runChosen}>
            {menu.map((item) => (
              <DropdownMenuItem
                key={item.label}
                disabled={item.disabled}
                onSelect={() => {
                  chosen.current = item.onSelect
                }}
                className={cn(
                  item.destructive && 'text-destructive focus:text-destructive'
                )}
              >
                {item.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  )
}
