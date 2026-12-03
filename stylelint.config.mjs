import { commentAllowListMessage, stylelintCommentPattern } from './lint/comment-allow-list.mjs';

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

const bemClassName =
  /^[a-z][a-z0-9]*(-[a-z0-9]+)*(__[a-z0-9]+(-[a-z0-9]+)*)?(--[a-z0-9]+(-[a-z0-9]+)*)?$/;

export default {
  extends: ['stylelint-config-standard'],
  ignoreDisables: true,
  ignoreFiles: ['src/styles/tokens.css', 'src/styles/workbench-swatches.css'],
  overrides: [{ files: ['**/*.astro'], customSyntax: 'postcss-html' }],
  rules: {
    ...formattingRulesOff,
    ...rulesOffForExistingViolations,
    'comment-pattern': [stylelintCommentPattern, { message: commentAllowListMessage }],
    'selector-class-pattern': bemClassName,
    'selector-pseudo-class-no-unknown': [true, { ignorePseudoClasses: ['global'] }],
  },
};
