import { Page } from '@/components/page'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import { Tabs } from '@/vendor/opencode-ui/src/navigation/tabs/tabs'
import { Activity } from './activity'
import { BalanceOverview } from './balance-overview'
import { Expenses } from './expenses'
import { useSettleUp } from './settle-up-dialog'
import { Settlements } from './settlements'

export default function SplitwisePage() {
  const settleUp = useSettleUp()
  return (
    <Page
      title='Splitwise'
      actions={
        <Button variant='contrast' onClick={() => settleUp({})}>
          Settle up
        </Button>
      }
    >
      <div class='flex min-w-0 flex-col gap-6'>
        <BalanceOverview />
        <Tabs variant='line' defaultValue='expenses' class='min-w-0'>
          <Tabs.List>
            <Tabs.Trigger value='expenses'>Expenses</Tabs.Trigger>
            <Tabs.Trigger value='activity'>Activity</Tabs.Trigger>
            <Tabs.Trigger value='settlements'>Settlements</Tabs.Trigger>
          </Tabs.List>
          <Tabs.Content value='expenses' class='min-w-0 pt-4'>
            <Expenses />
          </Tabs.Content>
          <Tabs.Content value='activity' class='min-w-0 pt-4'>
            <Activity />
          </Tabs.Content>
          <Tabs.Content value='settlements' class='min-w-0 pt-4'>
            <Settlements />
          </Tabs.Content>
        </Tabs>
      </div>
    </Page>
  )
}
