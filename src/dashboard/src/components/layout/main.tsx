import { cn } from '@/lib/utils'

export function Main({
  className,
  ...props
}: React.HTMLAttributes<HTMLElement>) {
  return (
    <main
      id='content'
      tabIndex={-1}
      className={cn(
        'mx-auto w-full max-w-270 px-4 py-6 outline-none',
        className
      )}
      {...props}
    />
  )
}
