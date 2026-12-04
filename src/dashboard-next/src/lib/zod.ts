import { z } from 'zod'

// script-src 'self' forbids eval: without this, zod probes `new Function` on
// the first object schema and the browser logs a CSP violation. Import z only
// from here so the config runs before any schema.
z.config({ jitless: true })

export { z }
