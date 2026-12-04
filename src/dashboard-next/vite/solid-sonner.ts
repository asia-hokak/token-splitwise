import type { Plugin } from 'vite'

export const STYLE_INJECT = 'function styleInject(css, { insertAt } = {}) {'

// solid-sonner appends a <style> when it loads, which the server's CSP
// (style-src 'self') blocks. Its stylesheet is imported from
// solid-sonner/styles.css instead, and the injection is turned off here.
export function solidSonnerWithoutStyleInjection(): Plugin {
  return {
    name: 'solid-sonner-without-style-injection',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]solid-sonner[\\/]dist[\\/][^\\/]+\.jsx?$/.test(id)) return
      if (!code.includes(STYLE_INJECT))
        throw new Error(
          `solid-sonner no longer defines styleInject in ${id}: recheck its CSP`
        )
      return code.replace(STYLE_INJECT, `${STYLE_INJECT} return;`)
    },
  }
}
