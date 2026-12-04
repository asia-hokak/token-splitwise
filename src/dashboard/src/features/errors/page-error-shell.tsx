import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'

export function PageErrorShell({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Header />

      <Main className='flex flex-1 flex-col items-center justify-center gap-2 text-center'>
        {children}
      </Main>
    </>
  )
}
