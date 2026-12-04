import { Skeleton } from '@/components/ui/skeleton'

type LoadingStateProps = {
  label?: string
  rows?: number
  layout?: 'list' | 'table'
}

const titleWidths = ['w-40', 'w-28', 'w-52']
const metaWidths = ['w-24', 'w-32', 'w-20']

// Same box model as ListRow, so the rows don't move when the data lands.
// Below sm a ListRow stacks its status or action under the text; so does this.
function ListRowSkeleton({ index }: { index: number }) {
  return (
    <div className='flex min-h-10 items-start py-1 sm:items-center'>
      <div className='flex flex-col py-1.5 sm:flex-row sm:items-center sm:gap-x-2 sm:py-0'>
        <span className='flex h-5 items-center'>
          <Skeleton className={`h-3 ${titleWidths[index % 3]}`} />
        </span>
        <span className='flex h-4 items-center'>
          <Skeleton className={`h-2.5 ${metaWidths[index % 3]}`} />
        </span>
        <span className='mt-1 flex h-6 items-center sm:hidden'>
          <Skeleton className='h-3 w-16' />
        </span>
      </div>
    </div>
  )
}

function LedgerRowSkeleton({ index }: { index: number }) {
  return (
    <div className='flex h-10 items-center gap-4 px-2'>
      <Skeleton className='h-3 w-20' />
      <Skeleton className={`h-3 ${titleWidths[index % 3]}`} />
      <Skeleton className='ms-auto h-3 w-14' />
    </div>
  )
}

export function LoadingState({
  label = 'Loading…',
  rows = 3,
  layout = 'list',
}: LoadingStateProps) {
  const Row = layout === 'table' ? LedgerRowSkeleton : ListRowSkeleton
  return (
    <div role='status'>
      <span className='sr-only'>{label}</span>
      <div
        aria-hidden
        className={
          layout === 'table' ? 'divide-y rounded-md border' : 'divide-y'
        }
      >
        {Array.from({ length: rows }, (_, index) => (
          <Row key={index} index={index} />
        ))}
      </div>
    </div>
  )
}
