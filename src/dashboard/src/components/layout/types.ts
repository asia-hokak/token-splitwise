import type { LinkProps } from '@tanstack/react-router'

type NavItem = {
  title: string
  url: NonNullable<LinkProps['to']>
  icon: React.ElementType
}

export type NavGroup = {
  title: string
  items: NavItem[]
}
