export function SkipToMain() {
  return (
    <a
      href='#content'
      onClick={() => document.getElementById('content')?.focus()}
      className='fixed start-44 z-999 -translate-y-52 bg-primary px-4 py-2 text-sm font-medium whitespace-nowrap text-primary-foreground opacity-95 shadow-sm transition hover:bg-primary/90 focus:translate-y-3 focus-visible:ring-1 focus-visible:ring-ring'
    >
      Skip to main content
    </a>
  )
}
