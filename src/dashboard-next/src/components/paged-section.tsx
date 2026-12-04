import { type JSX, Match, Show, Switch } from 'solid-js'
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
// page and load the rest on request.
export function PagedSection<T>(props: {
  query: PagedQuery<T>
  loadingLabel: string
  errorTitle: string
  empty: JSX.Element
  children: (items: T[]) => JSX.Element
}) {
  const retry = (run: () => void) =>
    retryCanWork(props.query.error) ? run : undefined

  return (
    <Switch>
      <Match when={pagedStatus(props.query) === 'loading'}>
        <LoadingState label={props.loadingLabel} />
      </Match>
      <Match when={pagedStatus(props.query) === 'error'}>
        <ErrorState
          title={props.errorTitle}
          description={errorMessage(props.query.error)}
          retrying={props.query.isFetching}
          onRetry={retry(() => void props.query.refetch())}
        />
      </Match>
      <Match when={pagedStatus(props.query) === 'empty'}>{props.empty}</Match>
      <Match when={true}>
        {props.children(pagedItems(props.query))}
        <Show
          when={!props.query.isFetchNextPageError}
          fallback={
            <ErrorState
              title='We could not load more.'
              description={errorMessage(props.query.error)}
              retrying={props.query.isFetchingNextPage}
              onRetry={retry(() => void props.query.fetchNextPage())}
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
                  void props.query.fetchNextPage()
              }}
            >
              Load more
            </Button>
          </Show>
        </Show>
      </Match>
    </Switch>
  )
}
