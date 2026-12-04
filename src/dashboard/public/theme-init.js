// External so CSP needs no 'unsafe-inline'. Mirrors ThemeProvider's rules;
// theme-init.test.tsx guards the keys and the palette list.
;(function () {
  var mode = null
  var palette = null
  try {
    mode = localStorage.getItem('token-splitwise-theme')
    palette = localStorage.getItem('token-splitwise-palette')
  } catch (blockedStorage) {}
  var darkOnly = [
    'catppuccin-frappe',
    'catppuccin-macchiato',
    'one-dark',
    'nord',
    'dracula',
    'tokyo-night',
  ]
  var forced = darkOnly.indexOf(palette) !== -1
  var dark =
    forced ||
    mode === 'dark' ||
    (mode !== 'light' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches)
  var root = document.documentElement
  if (forced || palette === 'catppuccin')
    root.setAttribute('data-theme', palette)
  else root.removeAttribute('data-theme')
  root.classList.toggle('dark', dark)
  root.style.colorScheme = dark ? 'dark' : 'light'
})()
