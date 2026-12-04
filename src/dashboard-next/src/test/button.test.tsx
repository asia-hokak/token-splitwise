import { render } from 'solid-js/web'
import { expect, test } from 'bun:test'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'

test('the vendored Button renders as a native button', () => {
  const root = document.createElement('div')
  document.body.append(root)
  const dispose = render(() => <Button variant='contrast'>Save</Button>, root)
  const button = root.querySelector('button')
  expect(button?.textContent).toBe('Save')
  expect(button?.getAttribute('type')).toBe('button')
  expect(button?.getAttribute('data-variant')).toBe('contrast')
  dispose()
  root.remove()
})
