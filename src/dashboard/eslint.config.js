import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist', 'src/routeTree.gen.ts'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/lib/zod.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          name: 'zod',
          message:
            "Import z from '@/lib/zod' so the CSP-safe config runs first.",
        },
      ],
    },
  },
  {
    // A failing matcher on a DOM node makes bun:test serialise the whole
    // happy-dom graph, which reached GBs of memory inside waitFor.
    files: ['**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...[
          "CallExpression[callee.name='expect'] > :first-child",
          "CallExpression[callee.name='expect'] > AwaitExpression:first-child > .argument",
          "CallExpression[callee.object.callee.name='expect'] > .arguments",
          "CallExpression[callee.object.object.callee.name='expect'] > .arguments",
        ].flatMap((target) =>
          ['callee.name', 'callee.property.name'].map((callee) => ({
            selector: `${target}[type='CallExpression'][${callee}=/^((query|get|find)(All)?By|querySelector|closest)/]`,
            message:
              'Do not hand a DOM node to a matcher. Assert a boolean, count or string, e.g. expect(screen.queryByRole(...) === null).toBe(true), or call getBy*/findBy* on its own to assert presence.',
          }))
        ),
        {
          selector:
            "CallExpression[callee.name='expect'] > MemberExpression:first-child[property.name='activeElement']",
          message:
            'Do not hand a DOM node to a matcher. Compare instead: expect(document.activeElement === el).toBe(true).',
        },
      ],
    },
  }
)
