import { createFileRoute } from '@tanstack/react-router'
import { redirectIfSignedIn, validateAuthSearch } from '@/lib/session'
import { SignIn } from '@/features/auth/sign-in'

export const Route = createFileRoute('/sign-in')({
  validateSearch: validateAuthSearch,
  beforeLoad: ({ context, search }) =>
    redirectIfSignedIn(context.queryClient, search.redirect),
  component: SignIn,
})
