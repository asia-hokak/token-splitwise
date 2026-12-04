import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

type EmptyStateProps = {
  title: string
  description?: React.ReactNode
  action?: React.ReactNode
  icon?: LucideIcon
  className?: string
}

export function EmptyState({
  title,
  description,
  action,
  icon: Icon,
  className,
}: EmptyStateProps) {
  return (
    <div className={cn('flex items-start gap-2 py-2', className)}>
      {Icon && (
        <Icon
          aria-hidden
          className='mt-0.5 size-4 shrink-0 text-muted-foreground'
        />
      )}
      <div className='flex min-w-0 flex-col items-start gap-0.5'>
        <p className='font-medium'>{title}</p>
        {description && <p className='text-muted-foreground'>{description}</p>}
        {action && <div className='mt-2'>{action}</div>}
      </div>
    </div>
  )
}
