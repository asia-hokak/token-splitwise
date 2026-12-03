import { Inbox, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

type EmptyStateProps = {
  /** What is empty, e.g. "No loans yet". */
  title: string
  description?: React.ReactNode
  /** The primary action that fills this surface, usually a <Button>. */
  action?: React.ReactNode
  icon?: LucideIcon
  className?: string
}

export function EmptyState({
  title,
  description,
  action,
  icon: Icon = Inbox,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-2 px-4 py-10 text-center',
        className
      )}
    >
      <Icon className='size-8 text-muted-foreground' aria-hidden />
      <p className='font-medium'>{title}</p>
      {description && (
        <p className='max-w-prose text-sm text-muted-foreground'>
          {description}
        </p>
      )}
      {action && <div className='mt-2'>{action}</div>}
    </div>
  )
}
