// happy-dom leaves window.isSecureContext undefined; a real browser reports a
// boolean, true on https and on localhost.
export function setSecureContext(value: boolean) {
  Object.defineProperty(window, 'isSecureContext', {
    value,
    configurable: true,
  })
}
