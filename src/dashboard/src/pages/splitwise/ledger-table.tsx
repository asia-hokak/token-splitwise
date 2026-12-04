import {
  For,
  type JSX,
  type ParentProps,
  Show,
  createSignal,
  onCleanup,
  onMount,
} from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { useGroupOptions } from '@/hooks/use-options'
import { isolate } from '@/lib/format'

export type LedgerColumn<T> = {
  header: JSX.Element
  cell: (row: T) => JSX.Element
  // The entry column takes the spare width; money aligns to the end.
  grow?: boolean
  end?: boolean
}

type Overflow = 'none' | 'more' | 'end'

// Ledgers keep their columns at every width and scroll sideways inside their
// own box; the page around them never does.
export function LedgerTable<T>(props: {
  caption: string
  columns: LedgerColumn<T>[]
  rows: T[]
}) {
  let scroller: HTMLDivElement | undefined
  const [overflow, setOverflow] = createSignal<Overflow>('none')

  onMount(() => {
    if (!scroller) return
    const box = scroller
    const measure = () => {
      const hidden = box.scrollWidth - box.clientWidth
      // RTL scrollLeft runs from 0 to -hidden; 1px absorbs subpixel rounding.
      const scrolled = Math.abs(box.scrollLeft)
      setOverflow(
        hidden <= 1 ? 'none' : scrolled >= hidden - 1 ? 'end' : 'more'
      )
    }
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    const table = box.querySelector('table')
    if (table) observer.observe(table)
    box.addEventListener('scroll', measure, { passive: true })
    onCleanup(() => {
      observer.disconnect()
      box.removeEventListener('scroll', measure)
    })
  })

  const scrolls = () => overflow() !== 'none'
  const align = (column: LedgerColumn<T>) =>
    [column.grow && 'w-full', column.end ? 'text-end' : 'text-start']
      .filter(Boolean)
      .join(' ')

  return (
    <div class='min-w-0'>
      <div class='relative overflow-hidden rounded-md border border-v2-border-border-muted has-[>div:focus-visible]:outline-2 has-[>div:focus-visible]:outline-v2-border-border-focus'>
        <div
          ref={(element) => (scroller = element)}
          role={scrolls() ? 'region' : undefined}
          aria-label={
            scrolls() ? `${props.caption}, scrolls sideways` : undefined
          }
          tabIndex={scrolls() ? 0 : undefined}
          class='overflow-x-auto outline-none'
        >
          <table class='w-full border-collapse text-[13px] text-v2-text-text-base'>
            <caption class='sr-only'>{props.caption}</caption>
            <thead>
              <tr class='h-10 border-b border-v2-border-border-muted'>
                <For each={props.columns}>
                  {(column) => (
                    <th
                      scope='col'
                      class={`px-3 font-medium whitespace-nowrap text-v2-text-text-muted ${align(column)}`}
                    >
                      {column.header}
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <For each={props.rows}>
                {(row) => (
                  <tr class='h-10 border-b border-v2-border-border-muted last:border-b-0 hover:bg-v2-overlay-simple-overlay-hover'>
                    <For each={props.columns}>
                      {(column) => (
                        <td
                          class={`px-3 py-1 align-middle whitespace-nowrap ${align(column)}`}
                        >
                          {column.cell(row)}
                        </td>
                      )}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <Show when={overflow() === 'more'}>
          <div
            aria-hidden='true'
            class='pointer-events-none absolute inset-y-0 end-0 w-8 bg-linear-to-l from-v2-background-bg-base rtl:bg-linear-to-r'
          />
        </Show>
      </div>
      <Show when={overflow() === 'more'}>
        <p
          aria-hidden='true'
          class='mt-1.5 flex items-center justify-end gap-1 text-[12px] text-v2-text-text-muted'
        >
          Scroll for more
          <Icon name='arrow-right' size='small' />
        </p>
      </Show>
    </div>
  )
}

// A 16px line keeps a row at 40px even when its entry wraps to two lines.
export function LedgerEntry(props: ParentProps<{ class?: string }>) {
  return (
    <div
      class={`w-max max-w-48 leading-4 wrap-anywhere whitespace-normal sm:max-w-64 ${props.class ?? ''}`}
    >
      {props.children}
    </div>
  )
}

export function LedgerNote(props: ParentProps) {
  return (
    <span class='text-[12px] leading-none text-v2-text-text-muted'>
      {' · '}
      <span>{props.children}</span>
    </span>
  )
}

// Nothing shows until the groups load; a group missing from your list is one
// you left or that was deleted.
export function GroupLabel(props: { groupId: string | undefined }) {
  const groups = useGroupOptions()
  const label = () => {
    if (!props.groupId || !groups.data) return undefined
    const name = groups.data.find((group) => group.id === props.groupId)?.name
    return name ? `Group: ${isolate(name)}` : "A group you're not in"
  }
  return (
    <Show when={label()}>{(text) => <LedgerNote>{text()}</LedgerNote>}</Show>
  )
}
