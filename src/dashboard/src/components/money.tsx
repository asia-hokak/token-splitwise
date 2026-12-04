import { Show, createUniqueId } from 'solid-js'
import { Icon } from '@opencode/ui/icon'
import type { Money as MoneyValue } from '@token-splitwise/sdk'
import { formatExactUsd, formatUsd, signOf } from '@/lib/format'
import { Popover } from '@/vendor/opencode-ui/src/components/popover'

// Two decimals by default; when that rounds, the amount opens a popover with
// the exact figure, which screen readers also get through aria-describedby.
export function Money(props: {
  value: MoneyValue | string
  signed?: boolean
  class?: string
}) {
  const id = createUniqueId()
  const amount = () =>
    typeof props.value === 'string' ? props.value : props.value.amount
  const exact = () => formatExactUsd(amount())
  const sign = () => signOf({ amount: amount(), currency: 'USD' })
  const signed = () => props.signed && sign() !== 0
  const withSign = (text: string) =>
    signed() && sign() === 1 ? `+${text}` : text
  const shown = () => withSign(formatUsd(amount()) ?? '')
  const exactShown = () => withSign(exact() ?? '')

  return (
    <Show
      when={exact() !== null}
      fallback={
        <span
          role='img'
          aria-label='Amount unavailable'
          class={`text-v2-text-text-muted ${props.class ?? ''}`}
        >
          —
        </span>
      }
    >
      <span
        class={`inline-flex items-center gap-1 tabular-nums ${props.class ?? ''}`}
      >
        {/* The sign carries the meaning, so colour is never the only signal. */}
        <Show when={signed()}>
          <Icon
            name='arrow-up'
            size='small'
            aria-hidden='true'
            class={
              sign() === 1
                ? 'shrink-0 text-v2-state-fg-success'
                : 'shrink-0 rotate-180 text-v2-state-fg-danger'
            }
          />
        </Show>
        <Show when={exactShown() !== shown()} fallback={shown()}>
          <Popover
            triggerAs='button'
            triggerProps={{
              type: 'button',
              'aria-describedby': id,
              class:
                'rounded-[4px] tabular-nums underline decoration-dotted underline-offset-2 hover:bg-v2-overlay-simple-overlay-hover',
            }}
            trigger={shown()}
          >
            <span class='text-[13px] text-v2-text-text-base tabular-nums'>
              {exactShown()}
            </span>
          </Popover>
          <span id={id} class='sr-only'>
            Exact amount {exactShown()}
          </span>
        </Show>
      </span>
    </Show>
  )
}
