// External so CSP needs no 'unsafe-inline'; theme-init.test.tsx guards the key.
;(function () {
  var stored = localStorage.getItem('token-splitwise-theme')
  var dark =
    stored === 'dark' ||
    (stored !== 'light' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches)
  var root = document.documentElement
  root.classList.toggle('dark', dark)
  root.style.colorScheme = dark ? 'dark' : 'light'
})()
