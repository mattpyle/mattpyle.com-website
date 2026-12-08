import { globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';
import { commentsPlugin } from '../../lint/comment-allow-list.mjs';
import { OUT_OF_SCOPE } from '../../lint/scope.mjs';

export default [
  globalIgnores(OUT_OF_SCOPE),
  {
    files: ['**/*.{ts,mts,cts,tsx,mjs,js,cjs,jsx}'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: { comments: commentsPlugin },
    rules: { 'comments/comment-allow-list': 'error' },
  },
];
