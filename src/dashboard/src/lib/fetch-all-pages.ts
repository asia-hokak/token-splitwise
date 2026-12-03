type Page<T> = { items: T[]; next_cursor?: string | null }

const MAX_PAGES = 20

export class PageCapError extends Error {
  name = 'PageCapError'
  constructor() {
    super(`This list is longer than ${MAX_PAGES} pages.`)
  }
}

// Pickers need every entry: a truncated list would hide people past the
// first page, so hitting the cap is an error rather than a partial list.
export async function fetchAllPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>
): Promise<T[]> {
  const items: T[] = []
  let cursor: string | undefined
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const page = await fetchPage(cursor)
    items.push(...page.items)
    if (!page.next_cursor) return items
    cursor = page.next_cursor
  }
  throw new PageCapError()
}
