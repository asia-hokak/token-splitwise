import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach } from 'bun:test'
import { installFetchMock, resetFetchMock } from './fetch-mock'

GlobalRegistrator.register({ url: 'http://dashboard.test' })
installFetchMock()

// Imported after the DOM exists: testing-library reads `document` on load.
const { cleanup } = await import('@testing-library/react')

afterEach(() => {
  cleanup()
  resetFetchMock()
  localStorage.clear()
  document.documentElement.className = ''
})
