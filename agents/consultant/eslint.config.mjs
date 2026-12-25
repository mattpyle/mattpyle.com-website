import tseslint from 'typescript-eslint';
import { commentsPlugin } from '../../lint/comment-allow-list.mjs';

export default [
  {
    files: ['**/*.{ts,mts,cts,tsx,mjs,js,cjs,jsx}'],
    languageOptions: { parser: tseslint.parser },
    linterOptions: { noInlineConfig: true },
    plugins: { comments: commentsPlugin },
    rules: { 'comments/comment-allow-list': 'error' },
  },
  {
    files: ['src/**/*.{ts,mts,mjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: String.raw`^(\.\.?/)+(scripts|tests)/`,
              message: 'The worker image holds only src/. Move the file into src/, or a worker that loads it breaks when it is deployed.',
            },
          ],
        },
      ],
    },
  },
];
