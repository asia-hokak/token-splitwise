import { type JSX, Match, Show, Switch, createEffect } from 'solid-js'
import { errorMessage } from '@/lib/errors'
import {
  type PagedQuery,
  pagedItems,
  pagedStatus,
  retryCanWork,
} from '@/lib/paging'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { ErrorState, LoadingState } from './states'

// One cursor-paged list from usePagedQuery: loading, error with retry, empty,
// the rows, and Load more while the server has more. Pages show one bounded
// page and load the rest on request. `children` gets an accessor and renders
// once, so a refetch updates rows in place (<For each={items()}>) instead of
// rebuilding them and dropping focus.
export function PagedSection<T>(props: {
  query: PagedQuery<T>
  loadingLabel: string
  errorTitle: string
  empty: JSX.Element
  children: (items: () => T[]) => JSX.Element
}) {
  const items = () => pagedItems(props.query)
  let region: HTMLDivElement | undefined
  let refocus = false
  // Try again and Load more unmount once their fetch succeeds, which drops
  // keyboard focus to <body>: move it to the nearest focusable container (a
  // tab panel, or <main id="content">).
  createEffect(() => {
    if (props.query.isFetching || !refocus) return
    refocus = false
    if (document.activeElement && document.activeElement !== document.body)
      return
    const target =
      region?.closest<HTMLElement>('[tabindex]') ??
      document.getElementById('content')
    target?.focus({ preventScroll: true })
  })
  const keepingFocus = (fetch: () => Promise<unknown>) => () => {
    refocus = true
    void fetch()
  }
  const retry = (fetch: () => Promise<unknown>) =>
    retryCanWork(props.query.error) ? keepingFocus(fetch) : undefined

  return (
    <div ref={(element) => (region = element)} class='flex flex-col'>
      <Switch>
        <Match when={pagedStatus(props.query) === 'loading'}>
          <LoadingState label={props.loadingLabel} />
        </Match>
        <Match when={pagedStatus(props.query) === 'error'}>
          <ErrorState
            title={props.errorTitle}
            description={errorMessage(props.query.error)}
            retrying={props.query.isFetching}
            onRetry={retry(() => props.query.refetch())}
          />
        </Match>
        <Match when={pagedStatus(props.query) === 'empty'}>{props.empty}</Match>
        <Match when={pagedStatus(props.query) === 'list'}>
          {props.children(items)}
          <Show
            when={!props.query.isFetchNextPageError}
            fallback={
              <ErrorState
                title='We could not load more.'
                description={errorMessage(props.query.error)}
                retrying={props.query.isFetchingNextPage}
                onRetry={retry(() => props.query.fetchNextPage())}
              />
            }
          >
            <Show when={props.query.hasNextPage}>
              <Button
                class='mt-2 self-start'
                variant={props.query.isFetchingNextPage ? 'loading' : 'neutral'}
                aria-disabled={props.query.isFetchingNextPage}
                onClick={() => {
                  if (!props.query.isFetchingNextPage)
                    keepingFocus(() => props.query.fetchNextPage())()
                }}
              >
                Load more
              </Button>
            </Show>
          </Show>
        </Match>
      </Switch>
    </div>
  )
}
