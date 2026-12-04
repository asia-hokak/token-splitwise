import type { JSX } from 'solid-js'

// Joins the parts that are present with " · ".
export function dotted(parts: JSX.Element[]): JSX.Element[] {
  return parts
    .filter((part) => part != null && part !== false)
    .flatMap((part, index) => (index > 0 ? [' · ', part] : [part]))
}
