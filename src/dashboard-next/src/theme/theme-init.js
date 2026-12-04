// Runs in <head> before the first paint, as an external file so the CSP needs
// no 'unsafe-inline'. It applies the same rules as src/theme/theme.tsx.
// vite/themes.ts fills in THEME_FILES (theme id → stylesheet URL) at build.
;(function () {
  var files = THEME_FILES
  var mode = null
  var palette = null
  var match = null
  var openCodePalette = null
  var openCodeMode = null
  try {
    mode = localStorage.getItem('token-splitwise-theme')
    palette = localStorage.getItem('token-splitwise-palette')
    match = localStorage.getItem('token-splitwise-match-opencode')
    openCodePalette = localStorage.getItem('token-splitwise-opencode-palette')
    openCodeMode = localStorage.getItem('token-splitwise-opencode-mode')
  } catch (blockedStorage) {}
  if (palette === 'tokyo-night') palette = 'tokyonight'
  var known = function (id) {
    return Object.prototype.hasOwnProperty.call(files, id)
  }
  if (match !== 'off') {
    if (openCodePalette === 'mono' || known(openCodePalette))
      palette = openCodePalette
    if (openCodeMode === 'light' || openCodeMode === 'dark') mode = openCodeMode
  }
  var dark =
    mode === 'dark' ||
    (mode !== 'light' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches)
  var root = document.documentElement
  root.setAttribute('data-color-scheme', dark ? 'dark' : 'light')
  root.style.colorScheme = dark ? 'dark' : 'light'
  if (known(palette)) {
    root.setAttribute('data-theme', palette)
    // Written by the parser, so the stylesheet blocks the first paint.
    document.write(
      '<link id="theme-stylesheet" rel="stylesheet" href="' +
        files[palette] +
        '">'
    )
  } else {
    root.removeAttribute('data-theme')
  }
})()
