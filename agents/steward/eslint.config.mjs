import tseslint from 'typescript-eslint';
import { commentsPlugin } from '../../lint/comment-allow-list.mjs';
import { historyCommentsPlugin } from './lint/no-history-comments.mjs';

export default [
  {
    files: ['src/**/*.{ts,js}'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: { comments: commentsPlugin, history: historyCommentsPlugin },
    rules: { 'comments/comment-allow-list': 'error', 'history/no-history-comments': 'error' },
  },
  {
    files: ['src/workflows/**/*.ts'],
    rules: { 'comments/comment-allow-list': ['error', { determinism: true }] },
  },
];
