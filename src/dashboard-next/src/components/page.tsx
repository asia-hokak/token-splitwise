import type { JSX, ParentProps } from 'solid-js'

// Every signed-in page starts with this: its h1 names the page (the sidebar
// link has the same name) and actions sit at the end.
export function Page(
  props: ParentProps<{
    title: string
    description?: string
    actions?: JSX.Element
  }>
) {
  return (
    <div class='mx-auto flex w-full max-w-5xl flex-col gap-6'>
      <div class='flex flex-wrap items-end justify-between gap-3'>
        <div class='flex flex-col gap-1'>
          <h1 class='text-[20px] leading-7 font-medium text-v2-text-text-base'>
            {props.title}
          </h1>
          {props.description && (
            <p class='text-[13px] text-v2-text-text-muted'>
              {props.description}
            </p>
          )}
        </div>
        {props.actions}
      </div>
      {props.children}
    </div>
  )
}
