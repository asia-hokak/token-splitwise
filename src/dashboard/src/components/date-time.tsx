import { cn } from '@/lib/utils'

const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

export function formatDate(timestamp: string) {
  const date = new Date(timestamp)
  return Number.isNaN(date.getTime()) ? '—' : dateFormat.format(date)
}

type TimestampProps = {
  value: string
  className?: string
}

function Timestamp({
  value,
  format,
  className,
}: TimestampProps & { format: Intl.DateTimeFormat }) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return <span className={cn('text-muted-foreground', className)}>—</span>
  }
  return (
    <time dateTime={value} className={cn('whitespace-nowrap', className)}>
      {format.format(date)}
    </time>
  )
}

export function DateTime(props: TimestampProps) {
  return <Timestamp {...props} format={dateTimeFormat} />
}

export function DateOnly(props: TimestampProps) {
  return <Timestamp {...props} format={dateFormat} />
}
