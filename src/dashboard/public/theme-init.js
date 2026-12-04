// External so CSP needs no 'unsafe-inline'. Mirrors ThemeProvider's rules;
// theme-init.test.tsx guards the keys and the palette list.
;(function () {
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
  var opencode = [
    'amoled',
    'aura',
    'ayu',
    'carbonfox',
    'catppuccin',
    'catppuccin-frappe',
    'catppuccin-macchiato',
    'cobalt2',
    'cursor',
    'dracula',
    'everforest',
    'flexoki',
    'github',
    'gruvbox',
    'kanagawa',
    'lucent-orng',
    'material',
    'matrix',
    'mercury',
    'monokai',
    'nightowl',
    'nord',
    'oc-2',
    'one-dark',
    'onedarkpro',
    'orng',
    'osaka-jade',
    'palenight',
    'rosepine',
    'shadesofpurple',
    'solarized',
    'synthwave84',
    'tokyonight',
    'vercel',
    'vesper',
    'zenburn',
  ]
  if (match !== 'off') {
    if (openCodePalette === 'mono' || opencode.indexOf(openCodePalette) !== -1)
      palette = openCodePalette
    if (openCodeMode === 'light' || openCodeMode === 'dark') mode = openCodeMode
  }
  var dark =
    mode === 'dark' ||
    (mode !== 'light' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches)
  var root = document.documentElement
  if (opencode.indexOf(palette) !== -1) root.setAttribute('data-theme', palette)
  else root.removeAttribute('data-theme')
  root.classList.toggle('dark', dark)
  root.style.colorScheme = dark ? 'dark' : 'light'
})()
