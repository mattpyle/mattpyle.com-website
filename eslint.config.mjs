import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import astro from 'eslint-plugin-astro';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { commentsPlugin } from './lint/comment-allow-list.mjs';
import { OUT_OF_SCOPE } from './lint/scope.mjs';

const SCRIPT = '{ts,mts,cts,tsx,mjs,js,cjs,jsx}';
const TYPESCRIPT = '{ts,mts,cts,tsx}';

export default defineConfig([
  globalIgnores(['src/data/page-paths.mjs', ...OUT_OF_SCOPE]),
  {
    files: ['src/**'],
    extends: [js.configs.recommended, tseslint.configs.recommended, astro.configs.recommended],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
  { files: [`*.${TYPESCRIPT}`, `{scripts,lint,tests}/**/*.${TYPESCRIPT}`], languageOptions: { parser: tseslint.parser } },
  { linterOptions: { noInlineConfig: true } },
  {
    files: ['**/*.astro', '**/*.astro/*.ts'],
    rules: { 'no-undef': 'off' },
  },
  {
    files: ['src/**'],
    rules: {
      'no-restricted-properties': [
        'error',
        ...['innerHTML', 'outerHTML', 'insertAdjacentHTML'].map((property) => ({
          property,
          message: 'Use textContent, so a visitor or agent string never becomes markup.',
        })),
      ],
    },
  },
  {
    files: ['**/*.astro'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...['JSXAttribute[name.name="style"]', 'JSXAttribute[name.namespace.name="define"][name.name.name="vars"]'].map(
          (selector) => ({
            selector,
            message: "The CSP's style-src has no 'unsafe-inline', so production refuses a style attribute. Use a class.",
          }),
        ),
      ],
    },
  },
  {
    files: ['**/*.astro', '**/*.astro/*.ts', '**/*.astro/*.js', `*.${SCRIPT}`, `{src,scripts,lint,tests}/**/*.${SCRIPT}`],
    plugins: { comments: commentsPlugin },
    rules: { 'comments/comment-allow-list': 'error' },
  },
]);
