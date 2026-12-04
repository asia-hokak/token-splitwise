import { render } from 'solid-js/web'
import { Button } from '@/vendor/opencode-ui/src/actions/button/button'
import './styles/index.css'

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root')

render(() => <Button variant='contrast'>Token Splitwise</Button>, root)
