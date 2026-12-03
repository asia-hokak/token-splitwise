import { useId } from 'react'
import type { ReactTable, RowData } from '@tanstack/react-table'
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { DataTableFeatures } from './features'

type DataTablePaginationProps<TData extends RowData> = {
  table: ReactTable<DataTableFeatures, TData>
  pageSizes?: readonly number[]
}

export function DataTablePagination<TData extends RowData>({
  table,
  pageSizes = [10, 20, 50],
}: DataTablePaginationProps<TData>) {
  const pageSizeId = useId()
  const { pageIndex, pageSize } = table.state.pagination
  const pageCount = Math.max(table.getPageCount(), 1)
  const rowCount = table.getRowCount()

  return (
    <div className='flex flex-wrap items-center justify-between gap-x-6 gap-y-2'>
      <p className='text-sm text-muted-foreground'>
        {rowCount} {rowCount === 1 ? 'row' : 'rows'}
      </p>
      <div className='flex flex-wrap items-center gap-x-6 gap-y-2'>
        <div className='flex items-center gap-2'>
          <label htmlFor={pageSizeId} className='text-sm font-medium'>
            Rows per page
          </label>
          <select
            id={pageSizeId}
            value={pageSize}
            onChange={(event) => table.setPageSize(Number(event.target.value))}
            className='h-8 rounded-md border border-input bg-transparent px-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30'
          >
            {pageSizes.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </div>
        <p className='text-sm font-medium' aria-live='polite'>
          Page {pageIndex + 1} of {pageCount}
        </p>
        <div className='flex items-center gap-2'>
          <Button
            variant='outline'
            size='icon-sm'
            className='hidden sm:inline-flex'
            aria-label='Go to first page'
            onClick={() => table.firstPage()}
            disabled={!table.getCanPreviousPage()}
          >
            <ChevronsLeft aria-hidden className='rtl:rotate-180' />
          </Button>
          <Button
            variant='outline'
            size='icon-sm'
            aria-label='Go to previous page'
            onClick={() => table.previousPage()}
            disabled={!table.getCanPreviousPage()}
          >
            <ChevronLeft aria-hidden className='rtl:rotate-180' />
          </Button>
          <Button
            variant='outline'
            size='icon-sm'
            aria-label='Go to next page'
            onClick={() => table.nextPage()}
            disabled={!table.getCanNextPage()}
          >
            <ChevronRight aria-hidden className='rtl:rotate-180' />
          </Button>
          <Button
            variant='outline'
            size='icon-sm'
            className='hidden sm:inline-flex'
            aria-label='Go to last page'
            onClick={() => table.lastPage()}
            disabled={!table.getCanNextPage()}
          >
            <ChevronsRight aria-hidden className='rtl:rotate-180' />
          </Button>
        </div>
      </div>
    </div>
  )
}
