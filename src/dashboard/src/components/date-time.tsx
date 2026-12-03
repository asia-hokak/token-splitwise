import { cn } from '@/lib/utils'

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

type DateTimeProps = {
  value: string
  className?: string
}

export function DateTime({ value, className }: DateTimeProps) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return <span className={cn('text-muted-foreground', className)}>—</span>
  }
  return (
    <time dateTime={value} className={cn('whitespace-nowrap', className)}>
      {dateTimeFormat.format(date)}
    </time>
  )
}
