import { routeTree } from '@/routeTree.gen'
import { type RouterHistory, createRouter } from '@tanstack/react-router'

export function createAppRouter(history?: RouterHistory) {
  return createRouter({ routeTree, history })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
