import { plugin } from 'bun'

// OpenCode's test preload (vendor/opencode-ui/test/solid-jsx.ts): tests run
// without Solid's compiler, so JSX compiles against Solid's hyperscript
// runtime. Under Bun 1.4.5 the transpiler leaves out the runtime import
// unless autoImportJSX is set, the one change from OpenCode's file.
const transpiler = new Bun.Transpiler({
  loader: 'tsx',
  autoImportJSX: true,
  trimUnusedImports: true,
  tsconfig: {
    compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'solid-js/h' },
  },
})

plugin({
  name: 'solid-jsx-runtime',
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      contents: transpiler.transformSync(await Bun.file(args.path).text()),
      loader: 'js',
    }))
  },
})
