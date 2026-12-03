import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach } from 'bun:test'

GlobalRegistrator.register({ url: 'http://dashboard.test' })

// Imported after the DOM exists: testing-library reads `document` on load.
const { cleanup } = await import('@testing-library/react')

afterEach(() => {
  cleanup()
  localStorage.clear()
  document.documentElement.className = ''
})
