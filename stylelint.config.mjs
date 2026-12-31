import { commentAllowListMessage, stylelintCommentPattern } from './lint/comment-allow-list.mjs';
import { GENERATED } from './lint/scope.mjs';

const formattingRulesOff = {
  'at-rule-empty-line-before': null,
  'comment-empty-line-before': null,
  'custom-property-empty-line-before': null,
  'declaration-empty-line-before': null,
  'rule-empty-line-before': null,
};

const rulesOffForExistingViolations = {
  'alpha-value-notation': null,
  'color-function-alias-notation': null,
  'color-function-notation': null,
  'color-hex-length': null,
  'declaration-block-no-redundant-longhand-properties': null,
  'hue-degree-notation': null,
  'keyframes-name-pattern': null,
  'lightness-notation': null,
  'media-feature-range-notation': null,
  'no-descending-specificity': null,
  'no-duplicate-selectors': null,
  'property-no-deprecated': null,
  'property-no-vendor-prefix': null,
  'value-keyword-case': null,
};

const rawColour = 'Read a colour token from tokens/*.tokens.json, not a raw colour';

const rawSize = 'Read a size from font.size in tokens/primitives.tokens.json, as var(--font-size-<step>)';

const typeStep = /^var\(--font-size-[a-z-]+\)$/;

const bemClassName =
  /^[a-z][a-z0-9]*(-[a-z0-9]+)*(__[a-z0-9]+(-[a-z0-9]+)*)?(--[a-z0-9]+(-[a-z0-9]+)*)?$/;

export default {
  extends: ['stylelint-config-standard'],
  ignoreDisables: true,
  ignoreFiles: GENERATED,
  overrides: [
    { files: ['**/*.astro'], customSyntax: 'postcss-html' },
    {
      files: ['src/styles/retro.css'],
      rules: { 'color-named': null, 'color-no-hex': null, 'function-disallowed-list': null },
    },
    {
      files: [
        'src/styles/retro.css',
        'src/styles/workbench-retro.css',
        'src/components/Guestbook.astro',
        'src/components/RetroHomeFurniture.astro',
        'src/components/WebRing.astro',
        'src/components/WebmasterNote.astro',
      ],
      rules: { 'declaration-property-value-allowed-list': null },
    },
  ],
  rules: {
    ...formattingRulesOff,
    ...rulesOffForExistingViolations,
    'color-named': ['never', { message: rawColour }],
    'color-no-hex': [true, { message: rawColour }],
    'function-disallowed-list': [
      ['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color'],
      { message: rawColour },
    ],
    'comment-pattern': [stylelintCommentPattern, { message: commentAllowListMessage }],
    'declaration-property-value-allowed-list': [
      { 'font-size': [typeStep, 'inherit'], font: ['inherit'] },
      { message: rawSize },
    ],
    'selector-class-pattern': bemClassName,
    'selector-pseudo-class-no-unknown': [true, { ignorePseudoClasses: ['global'] }],
  },
};
