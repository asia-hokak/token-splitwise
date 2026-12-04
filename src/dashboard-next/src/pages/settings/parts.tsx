import { type JSX, type ParentProps, Show, createUniqueId } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import type { z } from '@/lib/zod'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import {
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'

export function Card(
  props: ParentProps<{
    title: JSX.Element
    description?: JSX.Element
    actions?: JSX.Element
    level?: 'h2' | 'h3'
  }>
) {
  const headingId = createUniqueId()

  return (
    <section
      aria-labelledby={headingId}
      class='flex min-w-0 flex-col gap-4 rounded-[8px] border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-4'
    >
      <div class='flex flex-wrap items-start justify-between gap-3'>
        <div class='flex min-w-0 flex-col gap-1'>
          <Dynamic
            component={props.level ?? 'h2'}
            id={headingId}
            class='flex flex-wrap items-center gap-2 text-[15px] leading-5 font-medium wrap-anywhere text-v2-text-text-base'
          >
            {props.title}
          </Dynamic>
          <Show when={props.description}>
            <p class='text-[13px] text-v2-text-text-muted'>
              {props.description}
            </p>
          </Show>
        </div>
        {props.actions}
      </div>
      {props.children}
    </section>
  )
}

// While locked (a request in flight, or a secret on screen), Escape, a
// backdrop click and the close button all leave the dialog open. The
// dialog stack skips Escape inside [data-owns-escape]; stopping it here keeps
// it from Kobalte's own listener on the document.
export function FormDialog(
  props: ParentProps<{
    title: string
    description: JSX.Element
    locked: boolean
    footer: JSX.Element
    onSubmit?: (event: SubmitEvent) => void
  }>
) {
  const content = () => (
    <>
      <DialogBody class='flex flex-col gap-4 px-4'>{props.children}</DialogBody>
      <DialogFooter>{props.footer}</DialogFooter>
    </>
  )

  return (
    <Dialog fit preventBackdropDismiss={props.locked}>
      <div
        class='contents'
        data-owns-escape={props.locked ? '' : undefined}
        on:keydown={(event) => {
          if (props.locked && event.key === 'Escape') event.stopPropagation()
        }}
      >
        <DialogHeader hideClose={props.locked}>
          <DialogTitleGroup
            title={props.title}
            description={props.description}
          />
        </DialogHeader>
        <Show when={props.onSubmit} fallback={content()}>
          {(onSubmit) => (
            <form noValidate class='contents' onSubmit={onSubmit()}>
              {content()}
            </form>
          )}
        </Show>
      </div>
    </Dialog>
  )
}

export function Secret(props: {
  label: string
  value: string
  copyLabel: string
  onCopy: () => void
  warning: string
}) {
  const id = createUniqueId()

  return (
    <>
      <p
        role='alert'
        class='flex items-start gap-2 rounded-[6px] border border-v2-state-border-warning p-3 text-[13px] text-v2-text-text-base'
      >
        {props.warning}
      </p>
      <div class='flex flex-col gap-2'>
        <label for={id} class='text-[13px] font-medium text-v2-text-text-base'>
          {props.label}
        </label>
        <div class='flex items-center gap-2'>
          <input
            id={id}
            readOnly
            value={props.value}
            autocomplete='off'
            spellcheck={false}
            onFocus={(event) => event.currentTarget.select()}
            class='h-8 min-w-0 flex-1 rounded-[6px] border border-v2-border-border-base bg-v2-background-bg-base px-2 font-mono text-[13px] text-v2-text-text-base'
          />
          <Button
            autofocus
            variant='outline'
            icon='copy'
            aria-label={props.copyLabel}
            onClick={() => props.onCopy()}
          />
        </div>
      </div>
    </>
  )
}

// For createAuthForm: the first message per field, in schema order.
export function validateWith<N extends string>(schema: z.ZodType) {
  return (values: Record<N, string>) => {
    const errors: Partial<Record<N, string>> = {}
    const result = schema.safeParse(values)
    for (const issue of result.error?.issues ?? []) {
      const name = issue.path[0] as N
      errors[name] ??= issue.message
    }
    return errors
  }
}

// For when the element a dialog would return focus to has gone, as React's
// useReturnFocus fell back to the page.
export function focusContent() {
  document.getElementById('content')?.focus({ preventScroll: true })
}
