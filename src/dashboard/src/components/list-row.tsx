import { For, type JSX, Show, children, createUniqueId } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { IconButton } from '@opencode/ui/icon-button'
import { Menu } from '@/vendor/opencode-ui/src/navigation/menu/menu'

export function RowList(props: {
  label: string
  children: JSX.Element
  ref?: HTMLUListElement | ((el: HTMLUListElement) => void)
  tabIndex?: number
}) {
  return (
    <ul
      ref={props.ref}
      tabIndex={props.tabIndex}
      aria-label={props.label}
      class='divide-y divide-v2-border-border-muted'
    >
      {props.children}
    </ul>
  )
}

// A JSX prop read twice is rendered twice (refs run, a <Show> is always
// truthy), so each optional slot is resolved once and tested by its output.
function slot(read: () => JSX.Element) {
  const resolved = children(read)
  const present = () =>
    resolved
      .toArray()
      .some((part) => part != null && part !== false && part !== '')
  return [resolved, present] as const
}

export type RowMenuItem = {
  label: string
  onSelect: () => void
  danger?: boolean
  disabled?: boolean
}

export function ListRow(props: {
  title: JSX.Element
  titleId?: string
  titleClass?: string
  // Names the row in the menu button's label; defaults to the title.
  subject?: JSX.Element
  meta?: JSX.Element
  status?: JSX.Element
  action?: JSX.Element
  menu?: RowMenuItem[]
}) {
  const id = createUniqueId()
  const titleId = () => props.titleId ?? `${id}-title`
  let chosen: (() => void) | undefined
  const [subject, hasSubject] = slot(() => props.subject)
  const [meta, hasMeta] = slot(() => props.meta)
  const [status, hasStatus] = slot(() => props.status)
  const [action, hasAction] = slot(() => props.action)

  // Act only once the menu has closed and focus is back on the trigger, so a
  // dialog the action opens returns focus there instead of to a dead item.
  const runChosen = (event: Event) => {
    const run = chosen
    chosen = undefined
    if (!run) return
    event.preventDefault()
    document.getElementById(`${id}-trigger`)?.focus()
    run()
  }

  return (
    <li class='flex min-h-10 items-start gap-2 py-1 text-[13px] sm:items-center'>
      <div class='flex min-w-0 flex-1 flex-col gap-x-4 gap-y-1 py-1.5 sm:flex-row sm:items-center sm:py-0'>
        <div class='flex min-w-0 flex-1 flex-col sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-2'>
          <span
            id={titleId()}
            class={`font-medium wrap-anywhere text-v2-text-text-base ${props.titleClass ?? ''}`}
          >
            {props.title}
          </span>
          <Show when={hasMeta()}>
            <span class='text-[12px] wrap-anywhere text-v2-text-text-muted'>
              {meta()}
            </span>
          </Show>
        </div>
        <Show when={hasStatus() || hasAction()}>
          <div class='flex flex-wrap items-center gap-x-3 gap-y-1'>
            {status()}
            {action()}
          </div>
        </Show>
      </div>
      <Show when={props.menu}>
        {(menu) => (
          <Show
            when={menu().length > 0}
            // Keeps statuses aligned with rows that have a menu.
            fallback={<span aria-hidden='true' class='size-6 shrink-0' />}
          >
            <span id={`${id}-more`} hidden>
              More actions for
            </span>
            <Show when={hasSubject()}>
              <span id={`${id}-subject`} hidden>
                {subject()}
              </span>
            </Show>
            <Menu>
              <Menu.Trigger
                as={IconButton}
                id={`${id}-trigger`}
                variant='ghost'
                icon={<Icon name='outline-dots' />}
                aria-labelledby={`${id}-more ${hasSubject() ? `${id}-subject` : titleId()}`}
              />
              <Menu.Portal>
                <Menu.Content onCloseAutoFocus={runChosen}>
                  <For each={menu()}>
                    {(item) => (
                      <Menu.Item
                        disabled={item.disabled}
                        data-variant={item.danger ? 'critical' : undefined}
                        onSelect={() => (chosen = item.onSelect)}
                      >
                        {item.label}
                      </Menu.Item>
                    )}
                  </For>
                </Menu.Content>
              </Menu.Portal>
            </Menu>
          </Show>
        )}
      </Show>
    </li>
  )
}
