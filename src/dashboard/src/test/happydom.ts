import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach } from 'bun:test'
import { installFetchMock, resetFetchMock } from './fetch-mock'
import { setSecureContext } from './secure-context'

GlobalRegistrator.register({ url: 'http://dashboard.test' })
installFetchMock()
setSecureContext(true)

afterEach(() => {
  resetFetchMock()
  setSecureContext(true)
  localStorage.clear()
  document.body.innerHTML = ''
})
