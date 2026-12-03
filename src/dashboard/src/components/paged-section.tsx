import type {
  InfiniteData,
  UseInfiniteQueryResult,
} from '@tanstack/react-query'
import { ApiError } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { isStatus } from '@/lib/api'
import { formatWait } from '@/lib/format-wait'
import { Button } from '@/components/ui/button'
import { ErrorState } from '@/components/states/error-state'
import { LoadingState } from '@/components/states/loading-state'

type Page<T> = { items: T[]; next_cursor?: string | null }

type PagedSectionProps<T> = {
  query: UseInfiniteQueryResult<InfiniteData<Page<T>>>
  loadingLabel: string
  errorTitle: string
  empty: React.ReactNode
  children: (items: T[]) => React.ReactNode
}

// A validation failure's message is generic; the reasons are in its fields.
function fieldErrors(fields: Readonly<Record<string, string>>) {
  return Object.entries(fields)
    .map(([field, message]) => {
      const name = field.replace(/[_.]/g, ' ')
      const reason = message.replace(/\.$/, '')
      return `${name.charAt(0).toUpperCase()}${name.slice(1)}: ${reason}.`
    })
    .join(' ')
}

export function errorMessage(error: unknown) {
  if (error instanceof ApiError && error.code === 'idempotency_conflict') {
    return 'This request was already sent with different data. Close the dialog and try again.'
  }
  if (isStatus(error, 429)) {
    return error.retryAfterSeconds
      ? `Too many requests. Try again in ${formatWait(error.retryAfterSeconds)}.`
      : 'Too many requests. Wait a moment and try again.'
  }
  if (error instanceof ApiError && Object.keys(error.fields).length > 0) {
    return fieldErrors(error.fields)
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Something went wrong. Try again.'
}

export function PagedSection<T>({
  query,
  loadingLabel,
  errorTitle,
  empty,
  children,
}: PagedSectionProps<T>) {
  if (query.isPending) return <LoadingState label={loadingLabel} rows={3} />
  if (!query.data) {
    return (
      <ErrorState
        title={errorTitle}
        description={errorMessage(query.error)}
        onRetry={() => void query.refetch()}
      />
    )
  }

  const items = query.data.pages.flatMap((page) => page.items)
  if (items.length === 0) return empty

  return (
    <div className='flex flex-col gap-3'>
      {children(items)}
      {query.isFetchNextPageError && (
        <p role='alert' className='text-sm text-destructive'>
          {errorMessage(query.error)}
        </p>
      )}
      {query.hasNextPage && (
        <Button
          variant='outline'
          className='self-center'
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage && (
            <LoaderCircle aria-hidden className='animate-spin' />
          )}
          Load more
        </Button>
      )}
    </div>
  )
}
