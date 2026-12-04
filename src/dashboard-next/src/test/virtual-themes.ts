import { plugin } from 'bun'
import { themeFiles, themesModule } from '../../vite/themes.ts'

// Vite serves "virtual:themes" from vite/themes.ts; tests get the same module.
plugin({
  name: 'virtual-themes',
  setup(build) {
    build.module('virtual:themes', () => ({
      contents: themesModule(themeFiles()),
      loader: 'js',
    }))
  },
})
