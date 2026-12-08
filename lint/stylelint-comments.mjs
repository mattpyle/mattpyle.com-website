import { commentAllowListMessage, stylelintCommentPattern } from './comment-allow-list.mjs';

export const workspaceStylelint = {
  ignoreDisables: true,
  ignoreFiles: ['.cache/**'],
  rules: { 'comment-pattern': [stylelintCommentPattern, { message: commentAllowListMessage }] },
};
