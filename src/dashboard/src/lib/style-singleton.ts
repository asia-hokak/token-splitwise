// Replaces react-style-singleton's stylesheetSingleton in the build (see
// vite.config.ts): the original appends a <style>, which the CSP blocks, so
// Radix's scroll lock never applied. Constructed sheets are not subject to it.

// Safari before 16.4 lacks constructable sheets: skip the lock there instead of
// throwing inside Radix's effect.
const supportsAdoptedSheets = () =>
  typeof Document !== 'undefined' &&
  'adoptedStyleSheets' in Document.prototype &&
  typeof CSSStyleSheet === 'function' &&
  'replaceSync' in CSSStyleSheet.prototype

export function stylesheetSingleton() {
  if (!supportsAdoptedSheets()) return { add() {}, remove() {} }
  let counter = 0
  let sheet: CSSStyleSheet | null = null
  return {
    add(css: string) {
      if (counter === 0) {
        sheet = new CSSStyleSheet()
        sheet.replaceSync(css)
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
      }
      counter++
    },
    remove() {
      if (counter === 0) return
      counter--
      if (counter === 0 && sheet) {
        const adopted = sheet
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
          (other) => other !== adopted
        )
        sheet = null
      }
    },
  }
}
