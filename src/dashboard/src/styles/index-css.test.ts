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
