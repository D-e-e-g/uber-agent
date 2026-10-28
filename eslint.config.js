import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/', 'captures/', '.claude/', '.pi/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      // Allow the omit-by-destructuring idiom: const { dropped: _x, ...rest }
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
      // A `${...}` inside a plain string is a template literal that lost its backticks.
      'no-template-curly-in-string': 'error',
    },
  },
  {
    // Plain-node helper scripts (e.g. the grok smoke runner) use node globals.
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        performance: 'readonly',
      },
    },
  },
);
