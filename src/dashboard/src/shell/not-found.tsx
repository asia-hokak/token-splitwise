import { A } from '@solidjs/router'
import '@/vendor/opencode-ui/src/actions/button/button.css'
import { centred } from './page-error'

export function NotFound() {
  return (
    <div class={`h-full ${centred}`}>
      <p
        aria-hidden='true'
        class='text-[72px] leading-none font-medium text-v2-text-text-base'
      >
        404
      </p>
      <h1 class='text-[20px] leading-7 font-medium text-v2-text-text-base'>
        Page not found
      </h1>
      <p class='text-[13px] text-v2-text-text-muted'>
        The page you are looking for does not exist or has moved.
      </p>
      {/* A link styled as OpenCode's button: the vendored Button renders only
          a <button>. */}
      <A
        href='/'
        class='mt-4'
        data-component='button-v2'
        data-size='normal'
        data-variant='neutral'
      >
        Back to home
      </A>
    </div>
  )
}
