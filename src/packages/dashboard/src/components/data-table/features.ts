import {
  columnFilteringFeature,
  columnVisibilityFeature,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  filterFn_arrHas,
  filterFn_includesString,
  globalFilteringFeature,
  metaHelper,
  rowPaginationFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_basic,
  sortFn_datetime,
  sortFn_text,
  tableFeatures,
} from '@tanstack/react-table'

/** `label` names the column in the view options menu. */
export type DataTableColumnMeta = { label?: string }

/**
 * The one feature set every data table shares, so the generic parts in this
 * folder can rely on sorting, filtering, paging and visibility APIs.
 *
 * Pages pass it to `useTable({ features: dataTableFeatures, ... })` and own
 * the state (`state` + `on*Change`) so it can live in the URL. For server-side
 * data set `manualPagination` / `manualSorting` / `manualFiltering`.
 *
 * Set `meta.label` on hideable columns.
 * Faceted filters expect their column to use `filterFn: 'arrHas'`.
 * Money columns hold decimal strings: give them an explicit sortFn rather than
 * relying on text order.
 */
export const dataTableFeatures = tableFeatures({
  columnFilteringFeature,
  globalFilteringFeature,
  rowSortingFeature,
  rowPaginationFeature,
  columnVisibilityFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
  filterFns: {
    includesString: filterFn_includesString,
    arrHas: filterFn_arrHas,
  },
  sortFns: {
    alphanumeric: sortFn_alphanumeric,
    basic: sortFn_basic,
    datetime: sortFn_datetime,
    text: sortFn_text,
  },
  columnMeta: metaHelper<DataTableColumnMeta>(),
})

export type DataTableFeatures = typeof dataTableFeatures
