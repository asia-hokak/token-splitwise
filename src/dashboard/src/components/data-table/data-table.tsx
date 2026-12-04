import { useRef } from 'react'
import {
  FlexRender,
  type ReactTable,
  type RowData,
} from '@tanstack/react-table'
import { ArrowRight } from 'lucide-react'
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
import { useSidewaysOverflow } from './use-sideways-overflow'

type DataTableProps<TData extends RowData> = {
  table: ReactTable<DataTableFeatures, TData>
  caption: string
}

export function DataTable<TData extends RowData>({
  table,
  caption,
}: DataTableProps<TData>) {
  const rows = table.getRowModel().rows
  const scrollerRef = useRef<HTMLDivElement>(null)
  const overflow = useSidewaysOverflow(scrollerRef)
  const scrolls = overflow !== 'none'

  return (
    <div>
      <div className='relative overflow-hidden rounded-md border has-[>div:focus-visible]:border-ring has-[>div:focus-visible]:ring-[3px] has-[>div:focus-visible]:ring-ring/50'>
        {/* ui/table's own scroller is made overflow-visible so this div scrolls and can take focus and a name. */}
        <div
          ref={scrollerRef}
          role={scrolls ? 'region' : undefined}
          aria-label={scrolls ? `${caption}, scrolls sideways` : undefined}
          tabIndex={scrolls ? 0 : undefined}
          className='overflow-x-auto outline-none [&>[data-slot=table-container]]:overflow-visible'
        >
          <Table>
            <TableCaption className='sr-only'>{caption}</TableCaption>
            <TableHeader>
              {table.getHeaderGroups().map((headerGroup) => (
                <TableRow key={headerGroup.id}>
                  {headerGroup.headers.map((header) => (
                    <TableHead
                      key={header.id}
                      colSpan={header.colSpan}
                      className={header.column.columnDef.meta?.className}
                    >
                      {header.isPlaceholder ? null : (
                        <FlexRender header={header} />
                      )}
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
                      <TableCell
                        key={cell.id}
                        className={cell.column.columnDef.meta?.className}
                      >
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
                  />
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        {overflow === 'more' && (
          <div
            aria-hidden
            className='pointer-events-none absolute inset-y-0 end-0 w-8 bg-linear-to-l from-background rtl:bg-linear-to-r'
          />
        )}
      </div>
      {overflow === 'more' && (
        <p
          aria-hidden
          className='mt-1.5 flex items-center justify-end gap-1 text-xs text-muted-foreground'
        >
          Scroll for more
          <ArrowRight className='size-3 rtl:rotate-180' />
        </p>
      )}
    </div>
  )
}
