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
        'px-4 py-6 outline-none @7xl/content:mx-auto @7xl/content:w-full @7xl/content:max-w-7xl',
        className
      )}
      {...props}
    />
  )
}
