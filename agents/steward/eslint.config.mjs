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
    files: ['tests/**/*.ts'],
    ignores: ['tests/helpers/refusal.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/src/lib/readiness.js'],
              importNames: ['holdRefusal', 'serveOrRefuse'],
              message: 'Import it from tests/helpers/refusal.ts: that helper stops every refusal when its test ends, so a failed test cannot keep the file running.',
            },
          ],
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
