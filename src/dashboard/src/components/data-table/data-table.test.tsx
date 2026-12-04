import { createColumnHelper, useTable } from '@tanstack/react-table'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { DataTable } from './data-table'
import { type DataTableFeatures, dataTableFeatures } from './features'

type Share = { id: string; name: string; status: 'active' | 'paused' }

const helper = createColumnHelper<DataTableFeatures, Share>()
const columns = helper.columns([
  helper.accessor('name', { header: 'Name' }),
  helper.accessor('status', {
    header: 'Status',
    meta: { className: 'text-end' },
  }),
])

const SHARES: Share[] = [
  { id: 's1', name: 'Charlie', status: 'active' },
  { id: 's2', name: 'alpha', status: 'paused' },
  { id: 's3', name: 'Bravo', status: 'active' },
]
const NO_SHARES: Share[] = []

const observers: FakeResizeObserver[] = []

// happy-dom's ResizeObserver never fires; this one fires on demand.
class FakeResizeObserver {
  observed = new Set<Element>()
  constructor(private readonly callback: ResizeObserverCallback) {
    observers.push(this)
  }
  observe(target: Element) {
    this.observed.add(target)
  }
  unobserve(target: Element) {
    this.observed.delete(target)
  }
  disconnect() {
    this.observed.clear()
  }
  resize() {
    act(() => this.callback([], this as unknown as ResizeObserver))
  }
}

const realResizeObserver = globalThis.ResizeObserver
beforeEach(() => {
  observers.length = 0
  globalThis.ResizeObserver =
    FakeResizeObserver as unknown as typeof ResizeObserver
})
afterEach(() => {
  globalThis.ResizeObserver = realResizeObserver
})

// happy-dom has no layout, so the scroller's geometry is set by hand.
function layout(
  scroller: HTMLElement,
  box: { scrollWidth: number; clientWidth: number; scrollLeft?: number }
) {
  for (const [key, value] of Object.entries({ scrollLeft: 0, ...box })) {
    Object.defineProperty(scroller, key, { configurable: true, value })
  }
}

const scroller = () => {
  const node = screen.getByRole('table').parentElement?.parentElement
  if (!node) throw new Error('table has no scroll container')
  return node
}

const resizeAll = () => {
  for (const observer of observers) observer.resize()
}

const hintShown = () => screen.queryByText('Scroll for more') !== null
const regionShown = () => screen.queryByRole('region') !== null

function SharesTable({ data = SHARES }: { data?: Share[] }) {
  const table = useTable({
    features: dataTableFeatures,
    columns,
    data,
    getRowId: (row) => row.id,
  })

  return <DataTable table={table} caption='Shares' />
}

const bodyRows = () =>
  within(screen.getByRole('table'))
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent)

describe('DataTable', () => {
  test('renders every row in order inside a horizontal scroll container', () => {
    render(<SharesTable />)
    screen.getByRole('table', { name: 'Shares' })
    expect(scroller().className).toContain('overflow-x-auto')
    expect(bodyRows()).toEqual(['Charlieactive', 'alphapaused', 'Bravoactive'])
  })

  test("a column's meta className reaches its header and every cell", () => {
    render(<SharesTable />)
    const table = screen.getByRole('table')
    const status = [...table.querySelectorAll('tr')].map(
      (row) => row.children[1]
    )
    expect(status.length).toBe(4)
    expect(status.every((cell) => cell?.classList.contains('text-end'))).toBe(
      true
    )
    expect(table.querySelector('td')?.classList.contains('text-end')).toBe(
      false
    )
  })

  test('an empty data set renders one blank row across all columns', () => {
    render(<SharesTable data={NO_SHARES} />)
    const [row] = within(screen.getByRole('table')).getAllByRole('row').slice(1)
    const cells = row?.querySelectorAll('td')
    expect(cells?.length).toBe(1)
    expect(cells?.[0]?.getAttribute('colspan')).toBe('2')
    expect(cells?.[0]?.textContent).toBe('')
  })

  test('a table that fits shows no scroll hint and adds no tab stop', () => {
    render(<SharesTable />)
    layout(scroller(), { scrollWidth: 400, clientWidth: 400 })
    resizeAll()
    expect(hintShown()).toBe(false)
    expect(scroller().hasAttribute('tabindex')).toBe(false)
    expect(regionShown()).toBe(false)
  })

  test('a table wider than its container shows the hint and a named, focusable scroller', () => {
    render(<SharesTable />)
    layout(scroller(), { scrollWidth: 700, clientWidth: 400 })
    resizeAll()
    expect(hintShown()).toBe(true)
    const region = screen.getByRole('region', {
      name: 'Shares, scrolls sideways',
    })
    expect(region.tabIndex).toBe(0)
    expect(region.contains(screen.getByRole('table'))).toBe(true)
  })

  test('the hint goes away once the container is resized to fit', () => {
    render(<SharesTable />)
    layout(scroller(), { scrollWidth: 700, clientWidth: 400 })
    resizeAll()
    layout(scroller(), { scrollWidth: 700, clientWidth: 700 })
    resizeAll()
    expect(hintShown()).toBe(false)
    expect(regionShown()).toBe(false)
  })

  test('the hint hides at the inline end and returns when scrolled back', () => {
    render(<SharesTable />)
    layout(scroller(), { scrollWidth: 700, clientWidth: 400 })
    resizeAll()
    layout(scroller(), { scrollWidth: 700, clientWidth: 400, scrollLeft: 300 })
    fireEvent.scroll(scroller())
    expect(hintShown()).toBe(false)
    expect(scroller().tabIndex).toBe(0)
    layout(scroller(), { scrollWidth: 700, clientWidth: 400, scrollLeft: 120 })
    fireEvent.scroll(scroller())
    expect(hintShown()).toBe(true)
  })

  test('in RTL the hint hides at the inline end, where scrollLeft is negative', () => {
    render(
      <div dir='rtl'>
        <SharesTable />
      </div>
    )
    layout(scroller(), { scrollWidth: 700, clientWidth: 400 })
    resizeAll()
    expect(hintShown()).toBe(true)
    layout(scroller(), { scrollWidth: 700, clientWidth: 400, scrollLeft: -150 })
    fireEvent.scroll(scroller())
    expect(hintShown()).toBe(true)
    layout(scroller(), { scrollWidth: 700, clientWidth: 400, scrollLeft: -300 })
    fireEvent.scroll(scroller())
    expect(hintShown()).toBe(false)
  })

  test('unmounting disconnects the observer and removes the scroll listener', () => {
    const added = spyOn(HTMLElement.prototype, 'addEventListener')
    const removed = spyOn(HTMLElement.prototype, 'removeEventListener')
    const scrollListeners = (spy: typeof added, target: HTMLElement) =>
      spy.mock.calls
        .filter(
          ([type], i) => type === 'scroll' && spy.mock.contexts[i] === target
        )
        .map(([, listener]) => listener)
    try {
      const { unmount } = render(<SharesTable />)
      const target = scroller()
      const [onScroll] = scrollListeners(added, target)
      expect(typeof onScroll).toBe('function')
      expect(observers.some((observer) => observer.observed.size > 0)).toBe(
        true
      )
      unmount()
      expect(
        scrollListeners(removed, target).some(
          (listener) => listener === onScroll
        )
      ).toBe(true)
      expect(observers.every((observer) => observer.observed.size === 0)).toBe(
        true
      )
    } finally {
      added.mockRestore()
      removed.mockRestore()
    }
  })
})
