/** @type {import('prettier').Config} */
export default {
  semi: false,
  singleQuote: true,
  jsxSingleQuote: true,
  tabWidth: 2,
  printWidth: 80,
  trailingComma: 'es5',
  arrowParens: 'always',
  endOfLine: 'lf',
  // sort-imports must come before tailwindcss, which has to be last.
  plugins: [
    '@trivago/prettier-plugin-sort-imports',
    'prettier-plugin-tailwindcss',
  ],
  importOrder: [
    '^react$',
    '^react-dom/(.*)$',
    '^react/(.*)$',
    '<THIRD_PARTY_MODULES>',
    '^@/stores/(.*)$',
    '^@/lib/(.*)$',
    '^@/hooks/(.*)$',
    '^@/components/ui/(.*)$',
    '^@/components/(.*)$',
    '^@/features/(.*)$',
    '^[./]',
  ],
  importOrderSeparation: false,
  importOrderSortSpecifiers: true,
  tailwindStylesheet: './src/styles/index.css',
  tailwindFunctions: ['cn', 'clsx', 'cva'],
}
