import { Page } from '@/components/page'
import { ProvidersSection } from './providers'
import { SharesSection } from './shares'

export default function LendPage() {
  return (
    <Page title='Lend'>
      <ProvidersSection />
      <SharesSection />
    </Page>
  )
}
