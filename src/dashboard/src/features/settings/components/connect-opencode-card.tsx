import { Suspense, lazy, useState } from 'react'
import { Plug } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle } from '@/components/ui/card'

const ConnectOpenCodeDialog = lazy(() =>
  import('./connect-opencode-dialog').then((m) => ({
    default: m.ConnectOpenCodeDialog,
  }))
)

export function ConnectOpenCodeCard() {
  const [connecting, setConnecting] = useState(false)

  return (
    <Card>
      <CardHeader className='flex flex-wrap items-center justify-between gap-2'>
        <div className='grid gap-1.5'>
          <CardTitle>
            <h2>OpenCode plugin</h2>
          </CardTitle>
          <p className='text-sm text-muted-foreground'>
            The plugin signs in as you with a session token. Get one here.
          </p>
        </div>
        <Button onClick={() => setConnecting(true)}>
          <Plug aria-hidden />
          Connect OpenCode
        </Button>
      </CardHeader>

      {connecting && (
        <Suspense fallback={null}>
          <ConnectOpenCodeDialog onClose={() => setConnecting(false)} />
        </Suspense>
      )}
    </Card>
  )
}
