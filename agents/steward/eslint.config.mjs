import { globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { commentsPlugin } from '../../lint/comment-allow-list.mjs';
import { historyCommentsPlugin } from './lint/no-history-comments.mjs';

export default [
  globalIgnores(['.cache/**', '.workflow-bundles/**']),
  {
    files: ['**/*.{ts,mts,cts,tsx,mjs,js,cjs,jsx}'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: { comments: commentsPlugin },
    rules: { 'comments/comment-allow-list': 'error' },
  },
  {
    files: ['**/*.ts'],
    ignores: ['tests/helpers/test-env.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[object.name="TestWorkflowEnvironment"][property.name=/^create/]',
          message: 'Use createTestEnv or createLocalEnv from tests/helpers/test-env.ts: they set how test workers run workflows.',
        },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,js}'],
    plugins: { history: historyCommentsPlugin },
    rules: { 'history/no-history-comments': 'error' },
  },
  {
    files: ['src/workflows/**/*.ts'],
    rules: { 'comments/comment-allow-list': ['error', { determinism: true }] },
  },
];
