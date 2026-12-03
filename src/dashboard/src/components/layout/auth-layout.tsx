import { Coins } from 'lucide-react'
import { ThemeSwitch } from '@/components/theme-switch'

export function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className='relative flex min-h-svh flex-col items-center justify-center px-4 py-16'>
      <ThemeSwitch className='absolute end-4 top-4' />
      <main id='content' className='flex w-full max-w-sm flex-col gap-6'>
        <div className='flex items-center justify-center gap-2'>
          <div className='flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground'>
            <Coins className='size-4' aria-hidden />
          </div>
          <span className='text-lg font-semibold'>Token Splitwise</span>
        </div>
        <div className='rounded-xl border bg-card p-6 text-card-foreground'>
          {children}
        </div>
      </main>
    </div>
  )
}
