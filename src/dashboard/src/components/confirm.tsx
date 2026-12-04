import { type JSX, Show, children, createSignal } from 'solid-js'
import { errorMessage } from '@/lib/errors'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import type { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import {
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import { showDialog } from './focus'

export type ConfirmOptions = {
  title: JSX.Element
  description?: JSX.Element
  // Rendered under the description, e.g. a ShareTermsSummary.
  body?: JSX.Element
  confirmLabel: string
  danger?: boolean
  // Runs inside the dialog: it stays open, and cannot be dismissed, until
  // this settles; a rejection is shown in the dialog.
  onConfirm?: () => Promise<void>
}

let next = 0

// Resolves true once confirmed (and onConfirm succeeded), false when
// dismissed.
export function confirm(
  dialog: ReturnType<typeof useDialog>,
  options: ConfirmOptions
): Promise<boolean> {
  const id = `confirm-${++next}`
  let confirmed = false
  return new Promise((resolve) => {
    void showDialog(
      dialog,
      () => (
        <ConfirmDialog
          {...options}
          onConfirmed={() => {
            confirmed = true
            dialog.close(id)
          }}
          onCancel={() => dialog.close(id)}
        />
      ),
      () => resolve(confirmed),
      id
    )
  })
}

function ConfirmDialog(
  props: ConfirmOptions & { onConfirmed: () => void; onCancel: () => void }
) {
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal<string>()
  let confirmButton: HTMLButtonElement | undefined
  // Resolved once: reading a JSX prop twice would render it twice.
  const body = children(() => props.body)
  const hasBody = () =>
    body.toArray().some((part) => part != null && part !== false && part !== '')

  const run = async () => {
    if (pending()) return
    if (!props.onConfirm) return props.onConfirmed()
    setError(undefined)
    setPending(true)
    // Escape is held back only for keys pressed inside the dialog's wrapper.
    confirmButton?.focus()
    try {
      await props.onConfirm()
      props.onConfirmed()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog size='normal' fit preventBackdropDismiss={pending()}>
      <div
        class='contents'
        // The dialog stack and Kobalte both close on Escape; while pending,
        // data-owns-escape stops the first and stopPropagation the second.
        data-owns-escape={pending() ? '' : undefined}
        // Native, not delegated: it must stop the event before the document.
        on:keydown={(event: KeyboardEvent) => {
          if (event.key === 'Escape' && pending()) event.stopPropagation()
        }}
      >
        <DialogHeader hideClose>
          <DialogTitleGroup
            title={props.title}
            description={props.description}
          />
        </DialogHeader>
        <Show when={hasBody() || error()}>
          <DialogBody class='flex flex-col gap-3 px-4'>
            {body()}
            <Show when={error()}>
              <p role='alert' class='text-[13px] text-v2-state-fg-danger'>
                {error()}
              </p>
            </Show>
          </DialogBody>
        </Show>
        <DialogFooter>
          <Button variant='ghost' disabled={pending()} onClick={props.onCancel}>
            Cancel
          </Button>
          <Button
            ref={(el: HTMLButtonElement) => (confirmButton = el)}
            variant={
              pending() ? 'loading' : props.danger ? 'danger' : 'contrast'
            }
            // aria-disabled keeps focus here while the action runs.
            aria-disabled={pending()}
            onClick={() => void run()}
          >
            {props.confirmLabel}
          </Button>
        </DialogFooter>
      </div>
    </Dialog>
  )
}
