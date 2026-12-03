import { createFileRoute } from '@tanstack/react-router'
import { redirectIfSignedIn, validateAuthSearch } from '@/lib/session'
import { SignUp } from '@/features/auth/sign-up'

export const Route = createFileRoute('/sign-up')({
  validateSearch: validateAuthSearch,
  beforeLoad: ({ context }) => redirectIfSignedIn(context.queryClient),
  component: SignUp,
})
