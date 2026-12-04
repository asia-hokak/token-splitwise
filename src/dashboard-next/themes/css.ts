// Test helper: the declarations of one rule in a generated stylesheet.
export function declarations(css: string, selector: string) {
  const start = css.indexOf(`${selector} {`)
  if (start < 0) throw new Error(`no rule ${selector}`)
  const body = css.slice(start + selector.length + 2, css.indexOf('\n}', start))
  return new Map(
    [
      ...body.matchAll(
        /^\s*(--[\w-]+|color-scheme|background-color):\s*([^;]+);/gm
      ),
    ].map(([, name = '', value = '']) => [name, value])
  )
}
