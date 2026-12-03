import { CircleAlert, RotateCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

type ErrorStateProps = {
  /** What failed, e.g. "Couldn't load your loans." */
  title: string
  description?: React.ReactNode
  onRetry: () => void
  retryLabel?: string
  className?: string
}

export function ErrorState({
  title,
  description,
  onRetry,
  retryLabel = 'Try again',
  className,
}: ErrorStateProps) {
  return (
    <div
      role='alert'
      className={cn(
        'flex flex-col items-center justify-center gap-2 px-4 py-10 text-center',
        className
      )}
    >
      <CircleAlert className='size-8 text-destructive' aria-hidden />
      <p className='font-medium'>{title}</p>
      {description && (
        <p className='max-w-prose text-sm text-muted-foreground'>
          {description}
        </p>
      )}
      <Button variant='outline' className='mt-2' onClick={onRetry}>
        <RotateCw aria-hidden />
        {retryLabel}
      </Button>
    </div>
  )
}
