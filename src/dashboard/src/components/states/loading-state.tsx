import { Skeleton } from '@/components/ui/skeleton'

type LoadingStateProps = {
  label?: string
  rows?: number
}

export function LoadingState({
  label = 'Loading…',
  rows = 5,
}: LoadingStateProps) {
  return (
    <div role='status' aria-busy='true' className='flex flex-col gap-3'>
      <span className='sr-only'>{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} aria-hidden className='h-9 w-full' />
      ))}
    </div>
  )
}
