import type { ReactTable, RowData } from '@tanstack/react-table'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  DataTableFacetedFilter,
  type DataTableFilterOption,
} from './faceted-filter'
import type { DataTableFeatures } from './features'
import { DataTableViewOptions } from './view-options'

export type DataTableFilter = {
  columnId: string
  title: string
  options: readonly DataTableFilterOption[]
}

type DataTableToolbarProps<TData extends RowData> = {
  table: ReactTable<DataTableFeatures, TData>
  /** Placeholder and accessible name of the search box. */
  searchLabel: string
  filters?: readonly DataTableFilter[]
}

export function DataTableToolbar<TData extends RowData>({
  table,
  searchLabel,
  filters = [],
}: DataTableToolbarProps<TData>) {
  const { globalFilter, columnFilters } = table.state
  const search = typeof globalFilter === 'string' ? globalFilter : ''
  const isFiltered = search !== '' || columnFilters.length > 0

  return (
    <div className='flex flex-wrap items-center gap-2'>
      <Input
        type='search'
        placeholder={searchLabel}
        aria-label={searchLabel}
        value={search}
        onChange={(event) => table.setGlobalFilter(event.target.value)}
        className='h-8 w-full sm:w-64'
      />
      {filters.map((filter) => {
        const column = table.getColumn(filter.columnId)
        return column ? (
          <DataTableFacetedFilter
            key={filter.columnId}
            column={column}
            title={filter.title}
            options={filter.options}
          />
        ) : null
      })}
      {isFiltered && (
        <Button
          variant='ghost'
          size='sm'
          className='h-8'
          onClick={() => {
            table.setGlobalFilter('')
            table.setColumnFilters([])
          }}
        >
          Reset
          <X aria-hidden />
        </Button>
      )}
      <div className='ms-auto'>
        <DataTableViewOptions table={table} />
      </div>
    </div>
  )
}
