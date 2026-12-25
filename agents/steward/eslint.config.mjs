import { globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { commentsPlugin } from '../../lint/comment-allow-list.mjs';
import { historyCommentsPlugin } from './lint/no-history-comments.mjs';
import { stewardRules } from './lint/steward-rules.mjs';

const SRC = ['src/**/*.{ts,mts,mjs}'];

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
        {
          selector:
            'CallExpression[callee.property.name="runUntil"]:not([arguments.0.callee.name=/^(bounded|phase)$/]):not([arguments.0.callee.object.callee.name=/^(bounded|phase)$/]):not([arguments.0.callee.property.name="runUntil"])',
          message: 'Wrap the argument in bounded(...) or phase(...): a worker with no bound can outlive its test, and the file then never ends.',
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
    files: ['src/**/*.{ts,mts,mjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: String.raw`^(\.\.?/)+(scripts|tests|lint|briefs|vale)/`,
              message: 'The worker image holds only src/. Move the file into src/, or a worker that loads it breaks when it is deployed.',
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
  {
    files: ['src/**/*.{ts,mts,mjs}', 'tests/**/*.ts'],
    rules: { 'no-irregular-whitespace': ['error', { skipStrings: false }] },
  },
  {
    files: ['tests/**/*.ts'],
    ignores: ['tests/helpers/test-env.ts'],
    plugins: { steward: stewardRules },
    rules: { 'steward/skipping-server-per-test': 'error' },
  },
  {
    files: ['tests/**/*.test.ts'],
    plugins: { steward: stewardRules },
    rules: { 'steward/shared-workflow-bundle': 'error' },
  },
  {
    files: ['src/workflows/**/*.ts'],
    plugins: { steward: stewardRules },
    rules: {
      'steward/proxy-on-its-queue': 'error',
      'steward/no-queue-literal': 'error',
      'steward/patch-names-a-constant': 'error',
    },
  },
  {
    files: SRC,
    plugins: { steward: stewardRules },
    rules: {
      'steward/no-patch-activation-callback': 'error',
      'steward/long-stub-heartbeats': 'error',
      'steward/publish-not-as-fixer': 'error',
    },
  },
  {
    files: SRC,
    ignores: ['src/lib/agent-audit/{safe-fetch,request-signing,signed-fetch}.ts'],
    plugins: { steward: stewardRules },
    rules: { 'steward/sign-steward-requests': 'error' },
  },
  {
    files: SRC,
    ignores: ['src/activities/{fix-attempt,fix-review}.ts', 'src/lib/fix-attempt.ts', 'src/worker-hosted.ts'],
    plugins: { steward: stewardRules },
    rules: { 'steward/fixer-user-only': 'error' },
  },
  {
    files: SRC,
    ignores: ['src/lib/{stack,temporal-verbs}.ts', 'src/worker.ts', 'src/worker-hosted.ts'],
    plugins: { steward: stewardRules },
    rules: { 'steward/temporal-client-by-verb': 'error' },
  },
];
