import { useId, useState } from 'react'
import { negateMoney } from '@token-splitwise/sdk'
import { useMe } from '@/hooks/use-me'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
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

export function ExpensesTable() {
  const filterId = useId()
  const [filter, setFilter] = useState<ExpenseFilter>({ type: 'all' })
  const me = useMe().data
  const entries = useBalances().data?.entries ?? []
  const expenses = useExpenses(filter)

  const meInvolved = (expense: Expense) =>
    expense.debtor.id === me?.id || expense.creditor.id === me?.id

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
        {(rows) => (
          <div className='rounded-md border'>
            <Table>
              <TableCaption className='sr-only'>Expenses</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Expense</TableHead>
                  <TableHead>Kind</TableHead>
                  <TableHead className='text-end'>Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((expense) => (
                  <TableRow key={expense.id}>
                    <TableCell>
                      <DateTime value={expense.occurred_at} />
                    </TableCell>
                    <TableCell>
                      <span className='block w-max max-w-56 wrap-anywhere whitespace-normal'>
                        {describe(expense, me?.id)}
                      </span>
                      <GroupLabel groupId={expense.group_id} />
                    </TableCell>
                    <TableCell>
                      <Badge variant='outline'>
                        {expense.kind === 'usage' ? 'Usage' : 'Settlement'}
                      </Badge>
                    </TableCell>
                    <TableCell className='text-end'>
                      <Money
                        value={amountForMe(expense, me?.id)}
                        signed={meInvolved(expense)}
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </PagedSection>
    </div>
  )
}
