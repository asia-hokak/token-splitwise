import { createSignal } from 'solid-js'
import { negateMoney } from '@token-splitwise/sdk'
import { DateTime } from '@/components/date-time'
import { Money } from '@/components/money'
import { PagedSection } from '@/components/paged-section'
import { EmptyState } from '@/components/states'
import { useMe } from '@/hooks/use-me'
import { isolate } from '@/lib/format'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { FilterSelect } from './filter-select'
import {
  GroupLabel,
  type LedgerColumn,
  LedgerEntry,
  LedgerTable,
} from './ledger-table'
import {
  type Expense,
  type ExpenseFilter,
  nameFor,
  useBalances,
  useExpenses,
} from './queries'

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
    const recipient = debtor.id === meId ? 'you' : isolate(debtor.display_name)
    return `${isolate(nameFor(creditor, meId))} paid ${recipient}`
  }
  if (debtor.id === meId) return `You owe ${isolate(creditor.display_name)}`
  const owed = creditor.id === meId ? 'you' : isolate(creditor.display_name)
  return `${isolate(debtor.display_name)} owes ${owed}`
}

function amountForMe(expense: Expense, meId: string | undefined) {
  if (expense.debtor.id !== meId) return expense.amount
  try {
    return negateMoney(expense.amount)
  } catch {
    return expense.amount
  }
}

function ExpensesLedger(props: { rows: Expense[] }) {
  const me = useMe()
  const meId = () => me.data?.id
  const columns: LedgerColumn<Expense>[] = [
    {
      header: 'Expense',
      grow: true,
      cell: (row) => (
        <LedgerEntry class='lg:max-w-96'>
          {describe(row, meId())}
          <GroupLabel groupId={row.group_id} />
        </LedgerEntry>
      ),
    },
    {
      header: 'Amount',
      end: true,
      cell: (row) => (
        <Money
          value={amountForMe(row, meId())}
          signed={row.debtor.id === meId() || row.creditor.id === meId()}
        />
      ),
    },
    {
      header: 'Kind',
      cell: (row) => (row.kind === 'usage' ? 'Usage' : 'Settlement'),
    },
    {
      header: 'Date',
      cell: (row) => (
        <DateTime value={row.occurred_at} class='text-v2-text-text-muted' />
      ),
    },
  ]
  return <LedgerTable caption='Expenses' columns={columns} rows={props.rows} />
}

export function Expenses() {
  const [filter, setFilter] = createSignal<ExpenseFilter>({ type: 'all' })
  const balances = useBalances()
  const expenses = useExpenses(filter)
  const options = () => [
    { value: 'all', label: 'All expenses' },
    ...(balances.data?.entries ?? []).map(({ counterparty }) => {
      const name = isolate(counterparty.display_name ?? counterparty.id)
      return {
        value: `${counterparty.type}:${counterparty.id}`,
        label:
          counterparty.type === 'group' ? `Group: ${name}` : `With ${name}`,
      }
    }),
  ]

  return (
    <div class='flex min-w-0 flex-col gap-4'>
      <FilterSelect
        options={options()}
        value={filterValue(filter())}
        onValue={(value) => setFilter(parseFilter(value))}
      />
      <PagedSection
        query={expenses}
        loadingLabel='Loading expenses…'
        errorTitle="Couldn't load expenses."
        empty={
          <EmptyState
            title='No expenses yet'
            description={
              filter().type === 'all'
                ? 'Expenses appear when you use a shared provider or someone uses yours.'
                : 'Nothing matches this filter.'
            }
            action={
              filter().type === 'all' ? undefined : (
                <Button
                  variant='neutral'
                  onClick={() => setFilter({ type: 'all' })}
                >
                  Show all expenses
                </Button>
              )
            }
          />
        }
      >
        {(rows) => <ExpensesLedger rows={rows()} />}
      </PagedSection>
    </div>
  )
}
