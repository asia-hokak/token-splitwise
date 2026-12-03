// Replaces react-style-singleton's stylesheetSingleton in the build (see
// vite.config.ts): the original appends a <style>, which the CSP blocks, so
// Radix's scroll lock never applied. Constructed sheets are not subject to it.
export function stylesheetSingleton() {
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
