import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { URL, fileURLToPath } from 'node:url'
import { type Plugin, defineConfig } from 'vite'

const SONNER_INSERT_CSS = 'function __insertCSS(code) {'

// The server's CSP (style-src 'self') blocks the <style> sonner injects at
// runtime, which left every toast unstyled and off-screen. Its stylesheet is
// bundled from components/ui/sonner.tsx instead.
export function sonnerWithoutStyleInjection(): Plugin {
  return {
    name: 'sonner-without-style-injection',
    transform(code, id) {
      if (!/[\\/]sonner[\\/]dist[\\/]index\.mjs$/.test(id)) return
      if (!code.includes(SONNER_INSERT_CSS)) {
        throw new Error('sonner no longer defines __insertCSS: recheck its CSP')
      }
      return code.replace(SONNER_INSERT_CSS, `${SONNER_INSERT_CSS} return;`)
    },
  }
}

const STYLE_SINGLETON = fileURLToPath(
  new URL('./src/lib/style-singleton.ts', import.meta.url)
)

// react-style-singleton appends a <style> for Radix's scroll lock, which the
// CSP blocks too; its stylesheetSingleton is swapped for a CSSOM one.
export function styleSingletonThroughCssom(): Plugin {
  return {
    name: 'style-singleton-through-cssom',
    enforce: 'pre',
    transform(code, id) {
      const match =
        /[\\/]react-style-singleton[\\/]dist[\\/](es\d+)[\\/]singleton\.js$/.exec(
          id
        )
      if (!match) return
      if (match[1] === 'es5') {
        throw new Error('react-style-singleton resolved to its CommonJS build')
      }
      if (!code.includes('function makeStyleTag()')) {
        throw new Error(
          'react-style-singleton no longer has makeStyleTag: recheck its CSP'
        )
      }
      return `export { stylesheetSingleton } from ${JSON.stringify(STYLE_SINGLETON)}`
    },
  }
}

export default defineConfig({
  // The router plugin must run before the React plugin.
  plugins: [
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    sonnerWithoutStyleInjection(),
    styleSingletonThroughCssom(),
  ],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    // Same origin in development keeps the SameSite=Strict session cookie
    // working. The trailing slash leaves dashboard routes like /api-keys alone.
    proxy: {
      '/api/': 'http://localhost:8080',
      '/v1/': 'http://localhost:8080',
    },
  },
})
