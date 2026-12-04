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
  // The theme followed from OpenCode is kept as tui-<name> or gui-<name>. A
  // bare name was cached by the React dashboard without its source: the
  // terminal theme of that name if there is one, else the desktop one.
  var followed = function (value) {
    if (value === null || value === 'mono') return value
    if (/^tui-/.test(value)) return known(value) ? value : null
    if (/^gui-/.test(value)) {
      var id = value.slice(4)
      return known(id) && !/^tui-/.test(id) ? id : null
    }
    if (known('tui-' + value)) return 'tui-' + value
    return known(value) ? value : null
  }
  if (match !== 'off') {
    var openCodeTheme = followed(openCodePalette)
    if (openCodeTheme) palette = openCodeTheme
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
    // A stylesheet that fails to load (say a cached copy of this script names
    // a file a later deploy removed) leaves Mono for this page load; the
    // stored choice stays. Error events do not bubble, hence the capture.
    var onError = function (event) {
      if (event.target && event.target.id === 'theme-stylesheet') {
        document.removeEventListener('error', onError, true)
        event.target.remove()
        root.removeAttribute('data-theme')
      }
    }
    document.addEventListener('error', onError, true)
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
