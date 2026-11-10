import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['out/', 'dist/', 'node_modules/', '.autopilot/', 'test-results/', 'playwright-report/', 'e2e/fixtures/'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      'no-empty': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
