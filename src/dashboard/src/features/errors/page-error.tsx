import { Suspense, lazy } from 'react'
import {
  type ErrorComponentProps,
  useParentMatches,
  useRouter,
} from '@tanstack/react-router'
import { RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'

// The router imports this into the entry chunk; the shell's Header pulls in
// the sidebar, so that variant loads on demand.
const PageErrorShell = lazy(() =>
  import('./page-error-shell').then((m) => ({ default: m.PageErrorShell }))
)

// Never renders the error itself: its message can carry request details.
export function PageError({ reset }: ErrorComponentProps) {
  const router = useRouter()
  // Header needs the shell's SidebarProvider, which only wraps its children.
  const inShell = useParentMatches({
    select: (matches) =>
      matches.some((match) => match.routeId === '/_authenticated'),
  })

  const retry = () => {
    reset()
    void router.invalidate()
  }

  const content = (
    <>
      <h1 className='text-2xl font-bold tracking-tight'>
        Something went wrong on this page
      </h1>
      <p className='text-muted-foreground'>
        Try again. If it keeps happening, reload the app.
      </p>
      <Button className='mt-4' onClick={retry}>
        <RotateCw aria-hidden />
        Try again
      </Button>
    </>
  )

  const bare = (
    <main
      id='content'
      className='flex min-h-svh flex-col items-center justify-center gap-2 px-4 text-center'
    >
      {content}
    </main>
  )

  if (!inShell) return bare
  return (
    <Suspense fallback={bare}>
      <PageErrorShell>{content}</PageErrorShell>
    </Suspense>
  )
}
