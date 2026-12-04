import { useEffect, useRef } from 'react'
import type {
  InfiniteData,
  UseInfiniteQueryResult,
} from '@tanstack/react-query'
import { ApiError } from '@token-splitwise/sdk'
import { LoaderCircle } from 'lucide-react'
import { type ExternalToast, toast } from 'sonner'
import {
  NetworkError,
  insecureOriginMessage,
  isInsecureOrigin,
  isStatus,
  isUnauthorized,
  serverBusyMessage,
  sessionExpiredMessage,
} from '@/lib/api'
import { formatWait } from '@/lib/format-wait'
import { Button } from '@/components/ui/button'
import { ErrorState } from '@/components/states/error-state'
import { LoadingState } from '@/components/states/loading-state'

type Page<T> = { items: T[]; next_cursor?: string | null }

type PagedSectionProps<T> = {
  query: UseInfiniteQueryResult<InfiniteData<Page<T>>>
  loadingLabel: string
  loadingLayout?: 'list' | 'table'
  errorTitle: string
  empty: React.ReactNode
  children: (items: T[]) => React.ReactNode
}

// Server field names that read badly once humanised.
const fieldLabels: Record<string, string> = {
  base_url: 'Base URL',
  group_id: 'Group',
  'grantee.id': 'Friend or group',
  usd_limit: 'USD limit',
  'usd_limit.amount': 'USD limit',
}

function fieldLabel(field: string) {
  const name = field.replace(/[_.]/g, ' ')
  return fieldLabels[field] ?? `${name.charAt(0).toUpperCase()}${name.slice(1)}`
}

// A validation failure's message is generic; the reasons are in its fields.
function fieldErrors(fields: Readonly<Record<string, string>>) {
  return Object.entries(fields)
    .map(([field, message]) => {
      const reason = message.replace(/\.$/, '')
      return `${fieldLabel(field)}: ${reason}.`
    })
    .join(' ')
}

export function errorMessage(error: unknown) {
  if (error instanceof NetworkError) {
    return "Can't reach the server. Check your connection and try again."
  }
  if (error instanceof ApiError && error.code === 'idempotency_conflict') {
    return 'This request was already sent with different data. Close the dialog and try again.'
  }
  if (isUnauthorized(error)) {
    return isInsecureOrigin() ? insecureOriginMessage : sessionExpiredMessage
  }
  if (isStatus(error, 429)) {
    return error.retryAfterSeconds
      ? `Too many requests. Try again in ${formatWait(error.retryAfterSeconds)}.`
      : 'Too many requests. Wait a moment and try again.'
  }
  if (error instanceof ApiError && Object.keys(error.fields).length > 0) {
    return fieldErrors(error.fields)
  }
  if (isStatus(error, 404)) {
    return 'This no longer exists or you no longer have access. Close this and refresh.'
  }
  if (isStatus(error, 503)) return serverBusyMessage
  if (error instanceof ApiError && error.status >= 500) {
    return 'The server hit a problem. Try again in a moment.'
  }
  return error instanceof Error && error.message
    ? error.message
    : 'Something went wrong. Try again.'
}

// The session-expiry hook already toasts a 401 and sends the user to sign in.
export function toastError(
  error: unknown,
  message: string,
  options?: ExternalToast
) {
  if (!isUnauthorized(error)) toast.error(message, options)
}

export function PagedSection<T>({
  query,
  loadingLabel,
  loadingLayout,
  errorTitle,
  empty,
  children,
}: PagedSectionProps<T>) {
  const region = useRef<HTMLDivElement>(null)
  const refocus = useRef(false)
  // Try again and Load more unmount once their fetch succeeds, which would
  // drop keyboard focus to <body>. Use the same fallback as useReturnFocus:
  // the nearest focusable container (a tab panel, or <main id='content'>).
  useEffect(() => {
    if (!refocus.current || query.isFetching) return
    refocus.current = false
    if (document.activeElement !== document.body) return
    region.current
      ?.closest<HTMLElement>('[tabindex]')
      ?.focus({ preventScroll: true })
  })
  const keepingFocus = (fetch: () => Promise<unknown>) => () => {
    refocus.current = true
    void fetch()
  }

  function content() {
    if (query.isPending) {
      return <LoadingState label={loadingLabel} layout={loadingLayout} />
    }
    if (!query.data) {
      const retryCanWork =
        !isUnauthorized(query.error) &&
        !isStatus(query.error, 403) &&
        !isStatus(query.error, 404)
      return (
        <ErrorState
          title={errorTitle}
          description={errorMessage(query.error)}
          onRetry={retryCanWork ? keepingFocus(query.refetch) : undefined}
          retrying={query.isFetching}
        />
      )
    }

    const items = query.data.pages.flatMap((page) => page.items)
    if (items.length === 0) return empty

    return (
      <div className='flex flex-col gap-2'>
        {children(items)}
        {query.isFetchNextPageError && (
          <p role='alert' className='text-destructive'>
            {errorMessage(query.error)}
          </p>
        )}
        {query.hasNextPage && (
          <Button
            variant='outline'
            className='self-start'
            aria-disabled={query.isFetchingNextPage}
            onClick={
              query.isFetchingNextPage
                ? undefined
                : keepingFocus(query.fetchNextPage)
            }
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

  return <div ref={region}>{content()}</div>
}
