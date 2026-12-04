import { createColumnHelper, useTable } from '@tanstack/react-table'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, test } from 'bun:test'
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

  return <DataTable table={table} caption='Shares' />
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

  test('an empty data set renders one blank row across all columns', () => {
    render(<SharesTable data={NO_SHARES} />)
    const [row] = within(screen.getByRole('table')).getAllByRole('row').slice(1)
    const cells = row?.querySelectorAll('td')
    expect(cells?.length).toBe(1)
    expect(cells?.[0]?.getAttribute('colspan')).toBe('2')
    expect(cells?.[0]?.textContent).toBe('')
  })
})
