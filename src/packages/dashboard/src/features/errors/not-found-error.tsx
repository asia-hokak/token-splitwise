import { Link } from '@tanstack/react-router'
import { Button } from '@/components/ui/button'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'

export function NotFoundError() {
  return (
    <>
      <Header fixed>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col items-center justify-center gap-2 text-center'>
        <p className='text-7xl font-bold' aria-hidden>
          404
        </p>
        <h1 className='text-2xl font-bold tracking-tight'>Page not found</h1>
        <p className='text-muted-foreground'>
          The page you are looking for does not exist or has moved.
        </p>
        <Button asChild className='mt-4'>
          <Link to='/'>Back to home</Link>
        </Button>
      </Main>
    </>
  )
}
