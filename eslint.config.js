// Flat ESLint config (ESLint 9 + typescript-eslint 8). Type-checked linting.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['build/', '.build-*/', 'coverage/', 'node_modules/', 'bin/'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  // Plain JS config files (eslint.config.js, *.config.js) are not part of any tsconfig
  // project; turn off type-aware linting for them so the parser does not demand type info.
  {
    files: ['**/*.{js,cjs,mjs}'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  // node:test files legitimately float the promise returned by `test(...)` — the runner
  // tracks it. Every other promise must be awaited: fast-check 5's `fc.assert` is async, and
  // a property that nobody awaits can pass without having been checked.
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            {
              from: 'package',
              package: 'node:test',
              name: [
                'test',
                'it',
                'describe',
                'suite',
                'before',
                'after',
                'beforeEach',
                'afterEach',
              ],
            },
          ],
        },
      ],
    },
  },
  // The production composition reads the pause flag from the user's config directory. Tests
  // go through the helper, where writes are not paused by default. The live suite is left out:
  // it writes to a real account, so a real pause must stop it.
  {
    files: ['test/**/*.ts'],
    ignores: ['test/live/**', 'test/helpers/compose.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/src/mcp/compose.js'],
              importNames: ['composeServer'],
              message: 'Import composeServer from test/helpers/compose.js.',
            },
          ],
        },
      ],
    },
  },
);
