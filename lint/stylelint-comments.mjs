import { commentAllowListMessage, stylelintCommentPattern } from './comment-allow-list.mjs';
import { OUT_OF_SCOPE } from './scope.mjs';

export const workspaceStylelint = {
  ignoreDisables: true,
  ignoreFiles: [...OUT_OF_SCOPE, '.cache/**'],
  rules: { 'comment-pattern': [stylelintCommentPattern, { message: commentAllowListMessage }] },
};
