import { type JSX, Match, Show, Switch, createEffect } from 'solid-js'
import { errorMessage } from '@/lib/errors'
import {
  type PagedQuery,
  pagedItems,
  pagedStatus,
  retryCanWork,
} from '@/lib/paging'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { containerOf, refocusIfLost } from './focus'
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
  let loadingMore = false
  // Load more unmounts once the last page arrives, which drops focus to
  // <body>.
  createEffect(() => {
    if (props.query.isFetching || !loadingMore) return
    loadingMore = false
    refocusIfLost(containerOf(region))
  })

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
            onRetry={
              retryCanWork(props.query.error)
                ? () => void props.query.refetch()
                : undefined
            }
          />
        </Match>
        <Match when={pagedStatus(props.query) === 'empty'}>{props.empty}</Match>
        <Match when={pagedStatus(props.query) === 'list'}>
          {props.children(items)}
          <Show when={props.query.isFetchNextPageError}>
            <p role='alert' class='mt-2 text-[13px] text-v2-state-fg-danger'>
              {errorMessage(props.query.error)}
            </p>
          </Show>
          <Show when={props.query.hasNextPage}>
            <Button
              class='mt-2 self-start'
              variant={props.query.isFetchingNextPage ? 'loading' : 'neutral'}
              aria-disabled={props.query.isFetchingNextPage}
              onClick={() => {
                if (props.query.isFetchingNextPage) return
                loadingMore = true
                void props.query.fetchNextPage()
              }}
            >
              Load more
            </Button>
          </Show>
        </Match>
      </Switch>
    </div>
  )
}
