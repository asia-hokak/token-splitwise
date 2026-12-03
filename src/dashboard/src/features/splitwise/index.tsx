import { HandCoins } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'
import { BalanceOverview } from './components/balance-overview'
import { ExpensesTable } from './components/expenses-table'
import { SettlementsTable } from './components/settlements-table'
import { SplitwiseDialogs } from './components/splitwise-dialogs'
import {
  SplitwiseProvider,
  useSplitwise,
} from './components/splitwise-provider'
import { UsageTable } from './components/usage-table'

function SettleUpButton() {
  const { setDialog } = useSplitwise()
  return (
    <Button onClick={() => setDialog({ type: 'settle-up', defaults: {} })}>
      <HandCoins aria-hidden />
      Settle up
    </Button>
  )
}

export function Splitwise() {
  return (
    <SplitwiseProvider>
      <Header fixed>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div>
            <h1 className='text-2xl font-bold tracking-tight'>Splitwise</h1>
            <p className='text-muted-foreground'>
              Expenses, balances and settlements.
            </p>
          </div>
          <SettleUpButton />
        </div>

        <BalanceOverview />

        <Tabs defaultValue='expenses' className='gap-4'>
          <TabsList>
            <TabsTrigger value='expenses'>Expenses</TabsTrigger>
            <TabsTrigger value='activity'>Activity</TabsTrigger>
            <TabsTrigger value='settlements'>Settlements</TabsTrigger>
          </TabsList>
          <TabsContent value='expenses'>
            <ExpensesTable />
          </TabsContent>
          <TabsContent value='activity'>
            <UsageTable />
          </TabsContent>
          <TabsContent value='settlements'>
            <SettlementsTable />
          </TabsContent>
        </Tabs>
      </Main>

      <SplitwiseDialogs />
    </SplitwiseProvider>
  )
}
