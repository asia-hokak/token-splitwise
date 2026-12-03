import { ComingSoon } from '@/components/coming-soon'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'

export function Notifications() {
  return (
    <>
      <Header fixed>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div>
          <h1 className='text-2xl font-bold tracking-tight'>Notifications</h1>
          <p className='text-muted-foreground'>
            Share requests, decisions and limits.
          </p>
        </div>
        <ComingSoon />
      </Main>
    </>
  )
}
