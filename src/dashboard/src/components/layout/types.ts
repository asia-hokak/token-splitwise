import type { LinkProps } from '@tanstack/react-router'

export type NavItem = {
  title: string
  url: NonNullable<LinkProps['to']>
  icon: React.ElementType
}

export type NavGroup = {
  title: string
  items: NavItem[]
}
