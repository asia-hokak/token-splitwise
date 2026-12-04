import { useId, useMemo, useState } from 'react'
import { createColumnHelper, useTable } from '@tanstack/react-table'
import { negateMoney } from '@token-splitwise/sdk'
import { useMe } from '@/hooks/use-me'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
import { DataTable } from '@/components/data-table/data-table'
import {
  type DataTableFeatures,
  dataTableFeatures,
} from '@/components/data-table/features'
import { DateTime } from '@/components/date-time'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states/empty-state'
import {
  type Expense,
  type ExpenseFilter,
  nameFor,
  useBalances,
  useExpenses,
} from '../queries'
import { GroupLabel } from './group-label'
import { LedgerEntry } from './ledger-entry'

function filterValue(filter: ExpenseFilter) {
  return filter.type === 'all' ? 'all' : `${filter.type}:${filter.id}`
}

function parseFilter(value: string): ExpenseFilter {
  const [type, id] = value.split(':')
  if ((type === 'user' || type === 'group') && id) return { type, id }
  return { type: 'all' }
}

// A settlement's debtor is the recipient and its creditor the payer.
function describe(expense: Expense, meId: string | undefined) {
  const { debtor, creditor, kind } = expense
  if (kind === 'settlement') {
    const recipient = debtor.id === meId ? 'you' : debtor.display_name
    return `${nameFor(creditor, meId)} paid ${recipient}`
  }
  if (debtor.id === meId) return `You owe ${creditor.display_name}`
  const owed = creditor.id === meId ? 'you' : creditor.display_name
  return `${debtor.display_name} owes ${owed}`
}

function amountForMe(expense: Expense, meId: string | undefined) {
  if (expense.debtor.id !== meId) return expense.amount
  try {
    return negateMoney(expense.amount)
  } catch {
    return expense.amount
  }
}

const helper = createColumnHelper<DataTableFeatures, Expense>()

function ExpensesLedger({ rows }: { rows: Expense[] }) {
  const meId = useMe().data?.id
  const columns = useMemo(
    () =>
      helper.columns([
        helper.display({
          id: 'expense',
          header: 'Expense',
          meta: { className: 'w-full' },
          cell: ({ row }) => (
            <LedgerEntry className='lg:max-w-96'>
              {describe(row.original, meId)}
              <GroupLabel groupId={row.original.group_id} />
            </LedgerEntry>
          ),
        }),
        helper.display({
          id: 'amount',
          header: 'Amount',
          meta: { className: 'text-end' },
          cell: ({ row }) => {
            const { debtor, creditor } = row.original
            return (
              <Money
                value={amountForMe(row.original, meId)}
                signed={debtor.id === meId || creditor.id === meId}
              />
            )
          },
        }),
        helper.display({
          id: 'kind',
          header: 'Kind',
          cell: ({ row }) =>
            row.original.kind === 'usage' ? 'Usage' : 'Settlement',
        }),
        helper.display({
          id: 'date',
          header: 'Date',
          cell: ({ row }) => (
            <DateTime
              value={row.original.occurred_at}
              className='text-muted-foreground'
            />
          ),
        }),
      ]),
    [meId]
  )
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data: rows,
    getRowId: (row) => row.id,
  })
  return <DataTable table={table} caption='Expenses' />
}

export function ExpensesTable() {
  const filterId = useId()
  const [filter, setFilter] = useState<ExpenseFilter>({ type: 'all' })
  const entries = useBalances().data?.entries ?? []
  const expenses = useExpenses(filter)

  return (
    <div className='flex flex-col gap-4'>
      <div className='flex flex-wrap items-center gap-2'>
        <Label htmlFor={filterId}>Show</Label>
        <NativeSelect
          id={filterId}
          className='w-full sm:w-64'
          value={filterValue(filter)}
          onChange={(event) => setFilter(parseFilter(event.target.value))}
        >
          <option value='all'>All expenses</option>
          {entries.map(({ counterparty }) => (
            <option
              key={`${counterparty.type}:${counterparty.id}`}
              value={`${counterparty.type}:${counterparty.id}`}
            >
              {counterparty.type === 'group' ? 'Group: ' : 'With '}
              {counterparty.display_name ?? counterparty.id}
            </option>
          ))}
        </NativeSelect>
      </div>

      <PagedSection
        query={expenses}
        loadingLabel='Loading expenses…'
        errorTitle="Couldn't load expenses."
        empty={
          <EmptyState
            title='No expenses yet'
            description={
              filter.type === 'all'
                ? 'Expenses appear when you use a shared provider or someone uses yours.'
                : 'Nothing matches this filter.'
            }
            action={
              filter.type === 'all' ? undefined : (
                <Button
                  variant='outline'
                  onClick={() => setFilter({ type: 'all' })}
                >
                  Show all expenses
                </Button>
              )
            }
          />
        }
      >
        {(rows) => <ExpensesLedger rows={rows} />}
      </PagedSection>
    </div>
  )
}
