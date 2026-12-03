// happy-dom has no layout, so these check the classes that let an unbroken
// name wrap where it is shown instead of being cut. The browser run checks
// that it does.

export function wraps(element: Element) {
  for (let el: Element | null = element; el; el = el.parentElement) {
    // Table cells are whitespace-nowrap; a wrapping name must undo that, and
    // w-max stops its column shrinking to one character when the table overflows.
    if (el.classList.contains('wrap-anywhere')) {
      if (!el.closest('td')) return true
      return ['whitespace-normal', 'w-max'].every((c) =>
        el.classList.contains(c)
      )
    }
    if (el.tagName === 'TD' || el.tagName === 'LI') return false
  }
  return false
}

export function wrapsText(container: Element, text: string) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.includes(text) && node.parentElement) {
      return wraps(node.parentElement)
    }
  }
  return false
}

export function cell(table: HTMLElement, column: string, row = 0) {
  const index = [...table.querySelectorAll('thead th')].findIndex(
    (th) => th.textContent?.trim() === column
  )
  const cell = table.querySelectorAll('tbody tr')[row]?.children[index]
  if (!cell) throw new Error(`no ${column} cell in row ${row}`)
  return cell
}
