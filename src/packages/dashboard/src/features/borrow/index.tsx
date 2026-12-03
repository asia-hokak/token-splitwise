import { ComingSoon } from '@/components/coming-soon'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'

export function Borrow() {
  return (
    <>
      <Header fixed>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div>
          <h1 className='text-2xl font-bold tracking-tight'>Borrow</h1>
          <p className='text-muted-foreground'>
            Providers and models shared with you.
          </p>
        </div>
        <ComingSoon />
      </Main>
    </>
  )
}
