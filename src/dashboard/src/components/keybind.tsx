import { type ShortcutId, shortcutKeys } from '@/lib/shortcuts'
import { cn } from '@/lib/utils'

export function Keybind({
  shortcut,
  className,
}: {
  shortcut: ShortcutId
  className?: string
}) {
  const { shown, spoken } = shortcutKeys(shortcut)
  return (
    <kbd
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 font-sans',
        className
      )}
    >
      {shown.map((key) => (
        <span
          key={key}
          aria-hidden
          className='min-w-5 rounded-sm border bg-muted px-1 text-center text-xs leading-4 font-medium text-muted-foreground'
        >
          {key}
        </span>
      ))}
      <span className='sr-only'>{spoken}</span>
    </kbd>
  )
}
