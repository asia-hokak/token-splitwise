import type { JSX, ParentProps } from 'solid-js'
import {
  Dialog,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'

// A dialog that cannot be closed (Escape, backdrop or close button) while its
// request is pending, so a slow request never resolves into a closed dialog.
export function GuardedDialog(
  props: ParentProps<{
    title: string
    description?: JSX.Element
    pending: boolean
  }>
) {
  return (
    <Dialog size='normal' fit preventBackdropDismiss={props.pending}>
      <div
        class='contents'
        // The provider skips Escape inside data-owns-escape; stopping it here
        // keeps it from Kobalte's own document listener too.
        data-owns-escape={props.pending ? '' : undefined}
        on:keydown={(event) => {
          if (props.pending && event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
      >
        <DialogHeader hideClose={props.pending}>
          <DialogTitleGroup
            title={props.title}
            description={props.description}
          />
        </DialogHeader>
        {props.children}
      </div>
    </Dialog>
  )
}
