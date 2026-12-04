import {
  columnVisibilityFeature,
  metaHelper,
  tableFeatures,
} from '@tanstack/react-table'

export const dataTableFeatures = tableFeatures({
  columnVisibilityFeature,
  columnMeta: metaHelper<{ className?: string }>(),
})

export type DataTableFeatures = typeof dataTableFeatures
