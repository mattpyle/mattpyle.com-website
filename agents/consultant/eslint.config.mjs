import tseslint from 'typescript-eslint';
import { commentsPlugin } from '../../lint/comment-allow-list.mjs';

export default [
  {
    files: ['src/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: { comments: commentsPlugin },
    rules: { 'comments/comment-allow-list': 'error' },
  },
];
