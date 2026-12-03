import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'

type LoadingStateProps = {
  /** Announced to screen readers, e.g. "Loading balances…". */
  label?: string
  /** Skeleton rows to draw; roughly match the content being loaded. */
  rows?: number
  className?: string
}

export function LoadingState({
  label = 'Loading…',
  rows = 5,
  className,
}: LoadingStateProps) {
  return (
    <div
      role='status'
      aria-busy='true'
      className={cn('flex flex-col gap-3', className)}
    >
      <span className='sr-only'>{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} aria-hidden className='h-9 w-full' />
      ))}
    </div>
  )
}
