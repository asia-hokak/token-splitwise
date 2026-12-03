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

export default defineConfig({
  // The router plugin must run before the React plugin.
  plugins: [
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    sonnerWithoutStyleInjection(),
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
