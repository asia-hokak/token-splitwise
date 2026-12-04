import { Fragment } from 'react'

export function dotted(parts: React.ReactNode[]) {
  return parts
    .filter((part) => part != null && part !== false)
    .map((part, index) => (
      <Fragment key={index}>
        {index > 0 && ' · '}
        {part}
      </Fragment>
    ))
}
