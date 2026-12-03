import { useState } from 'react'
import {
  type ColumnFiltersState,
  type PaginationState,
  type SortingState,
  createColumnHelper,
  useTable,
} from '@tanstack/react-table'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { EmptyState } from '@/components/states/empty-state'
import { DataTableColumnHeader } from './column-header'
import { DataTable } from './data-table'
import { type DataTableFeatures, dataTableFeatures } from './features'
import { DataTablePagination } from './pagination'
import { DataTableToolbar } from './toolbar'

type Share = { id: string; name: string; status: 'active' | 'paused' }

const helper = createColumnHelper<DataTableFeatures, Share>()
const columns = helper.columns([
  helper.accessor('name', {
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title='Name' />
    ),
    meta: { label: 'Name' },
  }),
  helper.accessor('status', {
    header: 'Status',
    enableSorting: false,
    filterFn: 'arrHas',
    meta: { label: 'Status' },
  }),
])

const SHARES: Share[] = [
  { id: 's1', name: 'Charlie', status: 'active' },
  { id: 's2', name: 'alpha', status: 'paused' },
  { id: 's3', name: 'Bravo', status: 'active' },
  { id: 's4', name: 'Delta', status: 'paused' },
  { id: 's5', name: 'Echo', status: 'active' },
]
const NO_SHARES: Share[] = []

// Mirrors how a page owns table state (later: in the URL).
function SharesTable({ data = SHARES }: { data?: Share[] }) {
  const [sorting, setSorting] = useState<SortingState>([])
  const [globalFilter, setGlobalFilter] = useState('')
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 2,
  })
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId: (row) => row.id,
    globalFilterFn: 'includesString',
    state: { sorting, globalFilter, columnFilters, pagination },
    onSortingChange: setSorting,
    onGlobalFilterChange: setGlobalFilter,
    onColumnFiltersChange: setColumnFilters,
    onPaginationChange: setPagination,
  })

  return (
    <>
      <output data-testid='state'>
        {JSON.stringify({ sorting, globalFilter, pagination })}
      </output>
      <DataTableToolbar
        table={table}
        searchLabel='Search shares'
        filters={[
          {
            columnId: 'status',
            title: 'Status',
            options: [
              { label: 'Active', value: 'active' },
              { label: 'Paused', value: 'paused' },
            ],
          },
        ]}
      />
      <DataTable
        table={table}
        caption='Shares'
        empty={<EmptyState title='No shares yet' />}
      />
      <DataTablePagination table={table} pageSizes={[2, 10]} />
    </>
  )
}

const bodyRows = () =>
  within(screen.getByRole('table'))
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent)

const ownedState = () =>
  JSON.parse(screen.getByTestId('state').textContent ?? '{}')

function openMenu(name: string) {
  fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' })
}

describe('DataTable', () => {
  test('renders the first page inside a horizontal scroll container', () => {
    render(<SharesTable />)
    const table = screen.getByRole('table', { name: 'Shares' })
    expect(table.parentElement?.className).toContain('overflow-x-auto')
    expect(bodyRows()).toEqual(['Charlieactive', 'alphapaused'])
  })

  test('an empty data set defers to the empty state across all columns', () => {
    render(<SharesTable data={NO_SHARES} />)
    const cell = screen.getByText('No shares yet').closest('td')
    expect(cell?.getAttribute('colspan')).toBe('2')
    expect(screen.getByText('Page 1 of 1')).toBeDefined()
  })

  test('sortable header cycles sort and exposes it via aria-sort', () => {
    render(<SharesTable />)
    const th = screen.getByRole('columnheader', { name: 'Name' })
    const button = within(th).getByRole('button', { name: 'Name' })
    expect(th.getAttribute('aria-sort')).toBe('none')
    // Non-sortable columns carry no aria-sort.
    expect(
      screen
        .getByRole('columnheader', { name: 'Status' })
        .hasAttribute('aria-sort')
    ).toBe(false)

    fireEvent.click(button)
    expect(th.getAttribute('aria-sort')).toBe('ascending')
    expect(bodyRows()).toEqual(['alphapaused', 'Bravoactive'])
    expect(ownedState().sorting).toEqual([{ id: 'name', desc: false }])

    fireEvent.click(button)
    expect(th.getAttribute('aria-sort')).toBe('descending')
    expect(bodyRows()).toEqual(['Echoactive', 'Deltapaused'])

    fireEvent.click(button)
    expect(th.getAttribute('aria-sort')).toBe('none')
    expect(ownedState().sorting).toEqual([])
  })

  test('pagination moves through pages and writes the owned state', () => {
    render(<SharesTable />)
    expect(screen.getByText('5 rows')).toBeDefined()
    expect(screen.getByText('Page 1 of 3')).toBeDefined()
    const previous = screen.getByRole('button', { name: 'Go to previous page' })
    expect(previous.hasAttribute('disabled')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Go to last page' }))
    expect(screen.getByText('Page 3 of 3')).toBeDefined()
    expect(bodyRows()).toEqual(['Echoactive'])
    expect(
      screen
        .getByRole('button', { name: 'Go to next page' })
        .hasAttribute('disabled')
    ).toBe(true)
    expect(ownedState().pagination).toEqual({ pageIndex: 2, pageSize: 2 })

    fireEvent.change(screen.getByLabelText('Rows per page'), {
      target: { value: '10' },
    })
    expect(screen.getByText('Page 1 of 1')).toBeDefined()
    expect(bodyRows()).toHaveLength(5)
  })
})

describe('DataTableToolbar', () => {
  test('search filters rows; Reset clears it', () => {
    render(<SharesTable />)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search shares' }), {
      target: { value: 'ALPHA' },
    })
    expect(bodyRows()).toEqual(['alphapaused'])
    expect(ownedState().globalFilter).toBe('ALPHA')

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(ownedState().globalFilter).toBe('')
    expect(bodyRows()).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()
  })

  test('search with no match shows the empty state', () => {
    render(<SharesTable />)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search shares' }), {
      target: { value: 'zzz' },
    })
    expect(screen.getByText('No shares yet')).toBeDefined()
  })

  test('faceted filter narrows rows by the checked values', () => {
    render(<SharesTable />)
    openMenu('Status')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Paused' }))
    // The menu stays open so several values can be checked.
    expect(
      screen
        .getByRole('menuitemcheckbox', { name: 'Paused' })
        .getAttribute('aria-checked')
    ).toBe('true')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    expect(screen.getByText('2 rows')).toBeDefined()
    expect(bodyRows()).toEqual(['alphapaused', 'Deltapaused'])
    expect(
      screen.getByRole('button', { name: 'Status 1 selected' })
    ).toBeDefined()

    openMenu('Status 1 selected')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Clear filter' }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByText('5 rows')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Status' })).toBeDefined()
  })

  test('view options hide a column', () => {
    render(<SharesTable />)
    openMenu('View')
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Status' }))
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('columnheader', { name: 'Status' })).toBeNull()
    expect(bodyRows()).toEqual(['Charlie', 'alpha'])
  })
})
