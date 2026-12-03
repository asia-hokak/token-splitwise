import {
  FlexRender,
  type ReactTable,
  type RowData,
} from '@tanstack/react-table'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { DataTableFeatures } from './features'

type DataTableProps<TData extends RowData> = {
  table: ReactTable<DataTableFeatures, TData>
  /** Rendered in a full-width row when there are no rows, usually <EmptyState>. */
  empty: React.ReactNode
  /** Accessible name for the table; visually hidden. */
  caption: string
}

function ariaSort(sorted: false | 'asc' | 'desc') {
  if (sorted === 'asc') return 'ascending'
  if (sorted === 'desc') return 'descending'
  return 'none'
}

export function DataTable<TData extends RowData>({
  table,
  empty,
  caption,
}: DataTableProps<TData>) {
  const rows = table.getRowModel().rows

  return (
    <div className='overflow-hidden rounded-md border'>
      <Table>
        <TableCaption className='sr-only'>{caption}</TableCaption>
        <TableHeader>
          {table.getHeaderGroups().map((headerGroup) => (
            <TableRow key={headerGroup.id}>
              {headerGroup.headers.map((header) => (
                <TableHead
                  key={header.id}
                  colSpan={header.colSpan}
                  aria-sort={
                    header.column.getCanSort()
                      ? ariaSort(header.column.getIsSorted())
                      : undefined
                  }
                >
                  {header.isPlaceholder ? null : <FlexRender header={header} />}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {rows.length ? (
            rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    <FlexRender cell={cell} />
                  </TableCell>
                ))}
              </TableRow>
            ))
          ) : (
            <TableRow className='hover:bg-transparent'>
              <TableCell
                colSpan={table.getVisibleLeafColumns().length}
                className='whitespace-normal'
              >
                {empty}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  )
}
