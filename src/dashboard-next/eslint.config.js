import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist', 'src/vendor', 'themes/generated'] },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // A failing matcher on a DOM node makes bun:test serialise the whole
    // happy-dom graph, which reached GBs of memory in the React dashboard.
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
            selector: `${target}[type='CallExpression'][${callee}=/^(querySelector|closest|getElementById)/]`,
            message:
              'Do not hand a DOM node to a matcher. Assert a boolean, count or string instead.',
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
