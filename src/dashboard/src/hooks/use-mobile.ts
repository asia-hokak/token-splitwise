import { type Accessor, createSignal, onCleanup } from 'solid-js'

const MOBILE_QUERY = '(max-width: 767px)'

export function useIsMobile(): Accessor<boolean> {
  const media = window.matchMedia(MOBILE_QUERY)
  const [matches, setMatches] = createSignal(media.matches)
  const onChange = () => setMatches(media.matches)
  media.addEventListener('change', onChange)
  onCleanup(() => media.removeEventListener('change', onChange))
  return matches
}
