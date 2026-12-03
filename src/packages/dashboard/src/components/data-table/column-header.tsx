import type { CellData, Column, RowData } from '@tanstack/react-table'
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import type { DataTableFeatures } from './features'

type DataTableColumnHeaderProps<
  TData extends RowData,
  TValue extends CellData,
> = {
  column: Column<DataTableFeatures, TData, TValue>
  title: string
  className?: string
}

/**
 * A header that toggles sorting (ascending, descending, off). DataTable puts
 * the matching `aria-sort` on the enclosing <th>.
 */
export function DataTableColumnHeader<
  TData extends RowData,
  TValue extends CellData,
>({ column, title, className }: DataTableColumnHeaderProps<TData, TValue>) {
  if (!column.getCanSort()) {
    return <span className={className}>{title}</span>
  }

  const sorted = column.getIsSorted()
  const Icon =
    sorted === 'asc' ? ArrowUp : sorted === 'desc' ? ArrowDown : ChevronsUpDown

  return (
    <Button
      variant='ghost'
      size='sm'
      className={cn('-ms-3 h-8', className)}
      onClick={column.getToggleSortingHandler()}
    >
      {title}
      <Icon aria-hidden className={cn(!sorted && 'text-muted-foreground')} />
    </Button>
  )
}
