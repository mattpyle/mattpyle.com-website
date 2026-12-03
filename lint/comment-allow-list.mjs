export const HAZARDS = [
  'hazard: sameAs lists GitHub and LinkedIn only; it is an entity statement, not a copy of any link list.',
  "hazard: every page must carry this describedby link to /llms.txt, as vercel.json's Link header does on /.",
  'hazard: tabindex="-1" lets the skip link move focus into <main>; without it the browser only scrolls.',
  'hazard: rename a font file when its content changes; vercel.json serves /fonts/* with an immutable cache header.',
  'hazard: these fallback metrics stop the swap to the web font shifting layout; recompute them when a font file changes.',
  'hazard: break-word lets a long inline token wrap inside the column at 320px; normal makes the page scroll sideways.',
  'hazard: this block clamps every animation and transition when the reader asks for reduced motion.',
  "hazard: every base rule below carries html:not([data-appearance='retro']) so retro wins by structure, not by specificity.",
  'hazard: this guard sits in :where() because components override this default; the full guard outranks a one-class component rule.',
  'hazard: the type and colour rules below put the retro guard in :where(); the layout rules take none, because retro shares the layout.',
  "hazard: set --fill with a class, never an inline style attribute; the CSP's style-src has no 'unsafe-inline'.",
  'hazard: this rule is unlayered, so it must never set margin-top or margin-inline; EntryBody.astro sets them in @layer components.',
  'hazard: move focus to <main> here; the banner hides outside retro and takes the focused button with it.',
  'hazard: this layered rule loses to the unlayered article .hero rule; never set max-width, margin-bottom or font here.',
  'hazard: overflow-wrap lets a long path in a fix title wrap; without it the row is wider than a phone.',
  `hazard: "all" must restore the server's count text; on a paginated page this script cannot recompute it.`,
  'hazard: keep the first column fixed; max-content misaligns the descriptions from card to card.',
  'hazard: a figure over six characters, such as "16 of 16", is set smaller so it fits half the column.',
  'hazard: format a date-only run in UTC; formatting it in America/Vancouver prints the day before.',
  'hazard: this sentence restates decidePublish in agents/steward/src/lib/scorecard-aggregate.ts; change both.',
  "hazard: add no bottom padding; SiteFooter's top margin is the gap, and padding here doubles it.",
  'hazard: keep one column here; the date and gates columns overflow a 320px viewport.',
  "hazard: .is-pinned must not change the rail's height; this test measures the height before pinning.",
  'hazard: open the details on wide screens; it is what shows the list where ::details-content is unsupported.',
  'hazard: pass one clock to every read, so the windows, the chart and the stamp agree.',
  'hazard: keep the underline; colour alone does not mark a link inside a paragraph (WCAG 1.4.1).',
  'hazard: keep syncUrlParam; without it every /changelog/?type= link opens unfiltered.',
  'hazard: keep the Ready flags; each astro:page-load run would otherwise bind a second listener.',
];

const PREFIXES = ['platform:', '@ts-', 'page-load-exempt:'];
const LINK = /https?:\/\/\S+/;
const PROPS_DOC_MAX = 120;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const commentAllowListMessage =
  'Comments are limited to: a `platform:` line, a link to an issue or spec, a tool directive, a one-line Props JSDoc of 120 characters or fewer, or a `hazard:` line listed in lint/comment-allow-list.mjs. Put the reason in a name, a type or a test.';

export function isAllowedText(text) {
  if (text.includes('\n')) return false;
  const line = text.trim();
  return HAZARDS.includes(line) || PREFIXES.some((prefix) => line.startsWith(prefix)) || LINK.test(line);
}

export const stylelintCommentPattern = new RegExp(
  `^\\s*(?:(?:${PREFIXES.map(escape).join('|')})[^\\n]*|[^\\n]*https?:\\/\\/[^\\n]*|(?:${HAZARDS.map(escape).join('|')})\\s*)$`,
);

function isPropsField(sourceCode, comment) {
  const token = sourceCode.getTokenAfter(comment, { includeComments: false });
  if (!token) return false;
  let node = sourceCode.getNodeByRangeIndex(token.range[0]);
  while (node && node.type !== 'TSPropertySignature') node = node.parent;
  return (
    node?.range[0] === token.range[0] &&
    node.parent?.type === 'TSInterfaceBody' &&
    node.parent.parent?.type === 'TSInterfaceDeclaration' &&
    node.parent.parent.id.name === 'Props'
  );
}

function isPropsDoc(sourceCode, comment) {
  if (comment.type !== 'Block' || !comment.value.startsWith('*')) return false;
  if (comment.value.includes('\n')) return false;
  if (comment.value.length + 4 > PROPS_DOC_MAX) return false;
  return isPropsField(sourceCode, comment);
}

const commentAllowList = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Allow only five kinds of comment in .astro files.' },
    messages: { notAllowed: commentAllowListMessage },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (comment.type === 'Shebang') continue;
          const text = comment.type === 'Block' ? comment.value.replace(/^\*/, '') : comment.value;
          if (isAllowedText(text) || isPropsDoc(sourceCode, comment)) continue;
          context.report({ loc: comment.loc, messageId: 'notAllowed' });
        }
      },
      AstroHTMLComment(node) {
        if (isAllowedText(node.value)) return;
        context.report({ node, messageId: 'notAllowed' });
      },
    };
  },
};

export const commentsPlugin = { rules: { 'comment-allow-list': commentAllowList } };
