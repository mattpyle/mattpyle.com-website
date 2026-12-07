import tseslint from 'typescript-eslint';
import { historyCommentsPlugin } from './lint/no-history-comments.mjs';

// No other rule runs on Steward's code: this config holds the one comment rule, and `npm run lint` in this package runs it.
export default [
  {
    files: ['src/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: { history: historyCommentsPlugin },
    rules: { 'history/no-history-comments': 'error' },
  },
];
