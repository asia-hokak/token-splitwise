import { HandCoins } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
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
    <Button
      size='sm'
      onClick={() => setDialog({ type: 'settle-up', defaults: {} })}
    >
      <HandCoins aria-hidden />
      <span className='max-sm:sr-only'>Settle up</span>
    </Button>
  )
}

export function Splitwise() {
  return (
    <SplitwiseProvider>
      <Header title='Splitwise'>
        <SettleUpButton />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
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
