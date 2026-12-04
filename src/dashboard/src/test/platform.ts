import { afterEach } from 'bun:test'

// Shadows happy-dom's navigator.platform; each test file that imports this
// restores it after every test.
export function setPlatform(platform: 'MacIntel' | 'Win32' | 'Linux x86_64') {
  Object.defineProperty(navigator, 'platform', {
    value: platform,
    configurable: true,
  })
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'platform')
})
