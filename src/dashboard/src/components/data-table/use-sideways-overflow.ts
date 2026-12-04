import { type RefObject, useEffect, useState } from 'react'

export type SidewaysOverflow = 'none' | 'more' | 'end'

export function useSidewaysOverflow(
  ref: RefObject<HTMLElement | null>
): SidewaysOverflow {
  const [overflow, setOverflow] = useState<SidewaysOverflow>('none')

  useEffect(() => {
    const scroller = ref.current
    if (!scroller) return

    const measure = () => {
      const hidden = scroller.scrollWidth - scroller.clientWidth
      // RTL scrollLeft runs from 0 to -hidden; 1px absorbs subpixel rounding.
      const scrolled = Math.abs(scroller.scrollLeft)
      setOverflow(
        hidden <= 1 ? 'none' : scrolled >= hidden - 1 ? 'end' : 'more'
      )
    }

    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    const table = scroller.querySelector('table')
    if (table) observer.observe(table)
    scroller.addEventListener('scroll', measure, { passive: true })
    return () => {
      observer.disconnect()
      scroller.removeEventListener('scroll', measure)
    }
  }, [ref])

  return overflow
}
