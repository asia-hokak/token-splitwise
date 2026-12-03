import type { Column, RowData } from '@tanstack/react-table'
import { ListFilter, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { DataTableFeatures } from './features'

export type DataTableFilterOption = {
  label: string
  value: string
  icon?: LucideIcon
}

type DataTableFacetedFilterProps<TData extends RowData> = {
  // v9's arrIncludesSome expects array row values; scalars need 'arrHas'.
  column: Column<DataTableFeatures, TData, unknown>
  title: string
  options: readonly DataTableFilterOption[]
}

// Filter values may come from the URL: keep only strings.
function selectedValues(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set()
  return new Set(value.filter((item) => typeof item === 'string'))
}

export function DataTableFacetedFilter<TData extends RowData>({
  column,
  title,
  options,
}: DataTableFacetedFilterProps<TData>) {
  const selected = selectedValues(column.getFilterValue())

  const toggle = (value: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) next.add(value)
    else next.delete(value)
    column.setFilterValue(next.size ? [...next] : undefined)
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant='outline' size='sm' className='h-8 border-dashed'>
          <ListFilter aria-hidden />
          {title}
          {selected.size > 0 && (
            <span className='rounded-sm bg-secondary px-1 text-xs text-secondary-foreground'>
              {selected.size}
              <span className='sr-only'> selected</span>
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='start' className='w-48'>
        {options.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.value}
            checked={selected.has(option.value)}
            onCheckedChange={(checked) => toggle(option.value, checked)}
            // Keep the menu open so several values can be picked.
            onSelect={(event) => event.preventDefault()}
          >
            {option.icon && (
              <option.icon aria-hidden className='text-muted-foreground' />
            )}
            {option.label}
          </DropdownMenuCheckboxItem>
        ))}
        {selected.size > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => column.setFilterValue(undefined)}>
              Clear filter
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
