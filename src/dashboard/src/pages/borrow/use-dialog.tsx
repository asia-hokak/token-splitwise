import { For } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import { IconButton } from '@opencode/ui/icon-button'
import { A } from '@solidjs/router'
import { copyText } from '@/lib/copy'
import { isolate } from '@/lib/format'
import { useDialog } from '@/vendor/opencode-ui/src/context/dialog'
import {
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitleGroup,
} from '@/vendor/opencode-ui/src/overlays/dialog/dialog'
import type { Borrowable } from './queries'

type Share = NonNullable<Borrowable['share']>

// Ids and names match GET /v1/models and the plugin's /models list:
// `<share_id>/<model>`, named "<model> · <owner handle>'s <provider>".
export function UseDialog(props: {
  provider: Borrowable['provider']
  share: Share
}) {
  const dialog = useDialog()
  return (
    <Dialog size='normal' fit>
      <DialogHeader>
        <DialogTitleGroup
          title={
            <span class='wrap-anywhere'>
              Use <bdi>{props.provider.display_name}</bdi> in OpenCode
            </span>
          }
          description='Run /models in OpenCode and pick one of these, or set the model id yourself. Usage counts against this share and is billed to you.'
        />
      </DialogHeader>
      <DialogBody>
        <ul class='flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4'>
          <For each={props.share.terms.models}>
            {(model) => {
              const id = `${props.share.id}/${model}`
              return (
                <li class='flex flex-col gap-1'>
                  <p class='text-[13px] font-medium wrap-anywhere text-v2-text-text-base'>
                    <bdi>{model}</bdi> · {props.share.lender.handle}'s{' '}
                    <bdi>{props.provider.display_name}</bdi>
                  </p>
                  <div class='flex items-center gap-2'>
                    <code class='min-w-0 flex-1 rounded-[6px] bg-v2-background-bg-layer-02 px-2 py-1 font-mono text-[12px] wrap-anywhere text-v2-text-text-base'>
                      {id}
                    </code>
                    <IconButton
                      variant='ghost'
                      aria-label={`Copy ${isolate(id)}`}
                      icon={<Icon name='copy' />}
                      onClick={() => void copyText(id, 'Model id', 'id')}
                    />
                  </div>
                </li>
              )
            }}
          </For>
        </ul>
      </DialogBody>
      <DialogFooter>
        <p class='text-[13px] text-v2-text-text-muted'>
          Not set up yet?{' '}
          <A
            href='/settings?tab=api-keys'
            onClick={() => dialog.close()}
            class='font-medium text-v2-text-text-base underline underline-offset-4'
          >
            Connect OpenCode in Settings
          </A>
        </p>
      </DialogFooter>
    </Dialog>
  )
}
