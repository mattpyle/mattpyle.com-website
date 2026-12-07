const CARD_IDENTIFIER = /\b(?:MPW|STW|ARG|SCR|KNW|MTG|BGT|KIT)-\d+\b/;
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/;

const noHistoryComments = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep card identifiers and ISO dates out of comments.' },
    messages: {
      cardIdentifier:
        'A comment holds the card identifier {{found}}. Card numbers go to the pull request and the build record; keep the fact the number stood for.',
      isoDate:
        'A comment holds the date {{found}}. Dates go to the pull request and the build record; keep the fact the date stood for.',
    },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (comment.type === 'Shebang') continue;
          const card = CARD_IDENTIFIER.exec(comment.value);
          if (card) context.report({ loc: comment.loc, messageId: 'cardIdentifier', data: { found: card[0] } });
          const date = ISO_DATE.exec(comment.value);
          if (date) context.report({ loc: comment.loc, messageId: 'isoDate', data: { found: date[0] } });
        }
      },
    };
  },
};

export const historyCommentsPlugin = { rules: { 'no-history-comments': noHistoryComments } };
