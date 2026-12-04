import { type JSX, Match, Switch } from 'solid-js'
import type {
  InfiniteData,
  UseInfiniteQueryResult,
} from '@tanstack/solid-query'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { ErrorState, LoadingState, errorMessage } from './states'

type Page<T> = { items: T[]; next_cursor?: string | null }

// One cursor-paged list: loading, error with retry, empty, the rows, and a
// Load more button while the server has more. Pages show a bounded list and
// load the rest on request.
export function PagedSection<T>(props: {
  query: UseInfiniteQueryResult<InfiniteData<Page<T>>>
  loadingLabel: string
  errorTitle: string
  empty: JSX.Element
  children: (items: T[]) => JSX.Element
}) {
  const items = () =>
    props.query.data?.pages.flatMap((page) => page.items) ?? []

  return (
    <Switch>
      <Match when={props.query.isPending}>
        <LoadingState label={props.loadingLabel} />
      </Match>
      <Match when={props.query.isError && !props.query.data}>
        <ErrorState
          title={props.errorTitle}
          description={errorMessage(props.query.error)}
          retrying={props.query.isFetching}
          onRetry={() => void props.query.refetch()}
        />
      </Match>
      <Match when={items().length === 0}>{props.empty}</Match>
      <Match when={true}>
        {props.children(items())}
        <Switch>
          <Match when={props.query.isFetchNextPageError}>
            <ErrorState
              title='We could not load more.'
              description={errorMessage(props.query.error)}
              retrying={props.query.isFetchingNextPage}
              onRetry={() => void props.query.fetchNextPage()}
            />
          </Match>
          <Match when={props.query.hasNextPage}>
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
          </Match>
        </Switch>
      </Match>
    </Switch>
  )
}
