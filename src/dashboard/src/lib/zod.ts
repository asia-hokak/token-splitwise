import { z } from 'zod'

// script-src 'self' forbids eval: without this, zod probes `new Function` on
// the first object schema and the browser logs a CSP violation. Importing z
// only from here runs the config before any schema without main.tsx pulling
// zod into the initial chunk.
z.config({ jitless: true })

export { z }
