import type { ParentProps } from 'solid-js'
import { ThemeSwitch } from './theme-switch'

export function AuthLayout(props: ParentProps) {
  return (
    <div class='relative flex min-h-svh flex-col items-center justify-center px-4 py-16'>
      <ThemeSwitch class='absolute end-4 top-4' />
      <main id='content' class='flex w-full max-w-sm flex-col gap-6'>
        <p class='text-center text-[16px] font-medium text-v2-text-text-base'>
          Token Splitwise
        </p>
        <div class='rounded-[10px] border border-v2-border-border-muted bg-v2-background-bg-base p-6 shadow-[var(--v2-elevation-raised)]'>
          {props.children}
        </div>
      </main>
    </div>
  )
}
