import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ThemeSwitch } from '@/components/theme-switch'

export function PageErrorShell({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Header fixed>
        <ThemeSwitch className='ms-auto' />
      </Header>

      <Main className='flex flex-1 flex-col items-center justify-center gap-2 text-center'>
        {children}
      </Main>
    </>
  )
}
