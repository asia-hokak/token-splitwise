import { createColumnHelper, useTable } from '@tanstack/react-table'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
import { EmptyState } from '@/components/states/empty-state'
import { DataTable } from './data-table'
import { type DataTableFeatures, dataTableFeatures } from './features'

type Share = { id: string; name: string; status: 'active' | 'paused' }

const helper = createColumnHelper<DataTableFeatures, Share>()
const columns = helper.columns([
  helper.accessor('name', { header: 'Name' }),
  helper.accessor('status', { header: 'Status' }),
])

const SHARES: Share[] = [
  { id: 's1', name: 'Charlie', status: 'active' },
  { id: 's2', name: 'alpha', status: 'paused' },
  { id: 's3', name: 'Bravo', status: 'active' },
]
const NO_SHARES: Share[] = []

function SharesTable({ data = SHARES }: { data?: Share[] }) {
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId: (row) => row.id,
  })

  return (
    <DataTable
      table={table}
      caption='Shares'
      empty={<EmptyState title='No shares yet' />}
    />
  )
}

const bodyRows = () =>
  within(screen.getByRole('table'))
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent)

describe('DataTable', () => {
  test('renders every row in order inside a horizontal scroll container', () => {
    render(<SharesTable />)
    const table = screen.getByRole('table', { name: 'Shares' })
    expect(table.parentElement?.className).toContain('overflow-x-auto')
    expect(bodyRows()).toEqual(['Charlieactive', 'alphapaused', 'Bravoactive'])
  })

  test('an empty data set defers to the empty state across all columns', () => {
    render(<SharesTable data={NO_SHARES} />)
    const cell = screen.getByText('No shares yet').closest('td')
    expect(cell?.getAttribute('colspan')).toBe('2')
  })
})
