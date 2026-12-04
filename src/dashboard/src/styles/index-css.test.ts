import { expect, test } from 'bun:test'

// happy-dom applies no stylesheet, so this checks the rule itself; the
// browser run checks it draws.
test('a focused tab panel shows the ring that ui/tabs.tsx removes', async () => {
  const css = await Bun.file(`${import.meta.dir}/index.css`).text()
  const rule = css.match(
    /\n\[data-slot='tabs-content'\]:focus-visible \{([^}]*)\}/
  )
  expect(rule?.[1]?.includes('var(--ring)') ?? false).toBe(true)
})

test('a highlighted menu item shows a ring outline, not only a background', async () => {
  const css = await Bun.file(`${import.meta.dir}/index.css`).text()
  const rule = css.match(
    /\n\[data-slot='dropdown-menu-item'\]:focus,\n\[data-slot='dropdown-menu-checkbox-item'\]:focus \{([^}]*)\}/
  )
  expect(/outline: 2px solid var\(--ring\);/.test(rule?.[1] ?? '')).toBe(true)
})

test('scrollbars take their colour from the theme, not the platform', async () => {
  const css = await Bun.file(`${import.meta.dir}/index.css`).text()
  expect(css).toContain('scrollbar-color: var(--border) transparent;')
})
