import { CircleAlert, LoaderCircle, RotateCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

type ErrorStateProps = {
  title: string
  description?: React.ReactNode
  onRetry?: () => void
  retrying?: boolean
  className?: string
}

export function ErrorState({
  title,
  description,
  onRetry,
  retrying = false,
  className,
}: ErrorStateProps) {
  return (
    <div role='alert' className={cn('flex items-start gap-2 py-2', className)}>
      <CircleAlert
        aria-hidden
        className='mt-0.5 size-4 shrink-0 text-destructive'
      />
      <div className='flex min-w-0 flex-col items-start gap-0.5'>
        <p className='font-medium'>{title}</p>
        {description && <p className='text-muted-foreground'>{description}</p>}
        {onRetry && (
          // aria-disabled, not disabled: a disabled button drops keyboard focus.
          <Button
            variant='outline'
            className='mt-2'
            aria-disabled={retrying}
            onClick={() => {
              if (!retrying) onRetry()
            }}
          >
            {retrying ? (
              <LoaderCircle aria-hidden className='animate-spin' />
            ) : (
              <RotateCw aria-hidden />
            )}
            Try again
          </Button>
        )}
      </div>
    </div>
  )
}
