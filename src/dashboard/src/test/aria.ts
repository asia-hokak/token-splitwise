// The text an element's aria-describedby points at, as a screen reader reads it.
export function describedText(element: Element) {
  return (element.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .map((id) => (id && document.getElementById(id)?.textContent) || '')
    .join(' ')
}
