import { cn } from '@/lib/utils'

// A 16px line keeps a row at 40px even when its entry wraps to two lines.
export function LedgerEntry({
  className,
  children,
}: {
  className?: string
  children: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'w-max max-w-48 leading-4 wrap-anywhere whitespace-normal sm:max-w-64',
        className
      )}
    >
      {children}
    </div>
  )
}

export function LedgerNote({ children }: { children: React.ReactNode }) {
  return (
    <span className='text-xs leading-none text-muted-foreground'>
      {' · '}
      <span>{children}</span>
    </span>
  )
}
