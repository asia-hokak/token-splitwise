import tailwindcss from '@tailwindcss/vite'
import { URL, fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import solid, { type Options } from 'vite-plugin-solid'
import { solidSonnerWithoutStyleInjection } from './vite/solid-sonner.ts'
import { opencodeThemes } from './vite/themes.ts'

const path = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url))
const ui = './src/vendor/opencode-ui/src'

// Static style={...} would otherwise be written into template HTML, which the
// server's CSP (style-src 'self') blocks; this sets them from JS instead.
// dom-expressions supports the option; vite-plugin-solid's types omit it.
const compiler = { inlineStyles: false } as NonNullable<Options['solid']>

export default defineConfig({
  // The solid-sonner patch reads the published source, so it runs before
  // vite-plugin-solid compiles that file's JSX.
  plugins: [
    solidSonnerWithoutStyleInjection(),
    solid({ solid: compiler }),
    tailwindcss(),
    opencodeThemes(),
  ],
  resolve: {
    // The vendored files import each other through OpenCode's package names;
    // tsconfig.json "paths" holds the same table.
    alias: [
      { find: /^@\//, replacement: `${path('./src')}/` },
      {
        find: /^@opencode\/ui\/icon$/,
        replacement: path(`${ui}/icons/icon/icon.tsx`),
      },
      {
        find: /^@opencode\/ui\/icon-button$/,
        replacement: path(`${ui}/actions/icon-button/icon-button.tsx`),
      },
      {
        find: /^@opencode\/ui\/tooltip$/,
        replacement: path(`${ui}/overlays/tooltip/tooltip.tsx`),
      },
      {
        find: /^@opencode\/util\/uuid$/,
        replacement: path('./src/vendor/opencode-util/src/uuid.ts'),
      },
    ],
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
