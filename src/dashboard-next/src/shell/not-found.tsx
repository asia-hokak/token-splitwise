import { A } from '@solidjs/router'
import { Page } from '@/components/page'

export function NotFound() {
  return (
    <Page title='Page not found'>
      <p class='text-[13px] text-v2-text-text-muted'>
        The page you are looking for does not exist or has moved.
      </p>
      <A
        href='/'
        class='self-start text-[13px] font-medium text-v2-text-text-base underline underline-offset-4'
      >
        Back to home
      </A>
    </Page>
  )
}
