import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach } from 'bun:test'
import { installFetchMock, resetFetchMock } from './fetch-mock'
import { setSecureContext } from './secure-context'

GlobalRegistrator.register({ url: 'http://dashboard.test' })
installFetchMock()
setSecureContext(true)

// Imported after the DOM exists: testing-library reads `document` on load.
const { cleanup } = await import('@testing-library/react')
const { toast } = await import('sonner')

afterEach(() => {
  cleanup()
  resetFetchMock()
  setSecureContext(true)
  localStorage.clear()
  document.documentElement.className = ''
  // Sonner keeps toasts in module state and replays them to a new Toaster.
  toast.dismiss()
})
