// One cursor page of a list endpoint, as the API returns it.
export const page = <T>(items: T[], next_cursor: string | null = null) => ({
  items,
  next_cursor,
})

export const pageResponse = <T>(items: T[]) => Response.json(page(items))
