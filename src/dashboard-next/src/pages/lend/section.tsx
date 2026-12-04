import type { JSX, ParentProps } from 'solid-js'

export function Section(
  props: ParentProps<{ id: string; title: string; actions?: JSX.Element }>
) {
  return (
    <section aria-labelledby={props.id} class='flex flex-col gap-3'>
      <div class='flex flex-wrap items-end justify-between gap-2'>
        <h2
          id={props.id}
          class='text-[15px] leading-6 font-medium text-v2-text-text-base'
        >
          {props.title}
        </h2>
        {props.actions}
      </div>
      {props.children}
    </section>
  )
}
