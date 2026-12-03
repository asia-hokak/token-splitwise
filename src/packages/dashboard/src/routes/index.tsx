import { createFileRoute, redirect } from '@tanstack/react-router'

// No overview page yet; Borrow is the landing screen.
export const Route = createFileRoute('/')({
  beforeLoad: () => {
    throw redirect({ to: '/borrow', replace: true })
  },
})
