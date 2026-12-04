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
  'hazard: retro.css restyles this markup under its data-module; rename the attribute and the retro styles stop matching.',
  "hazard: this selector's weight is set against the retro rules in retro.css; adding or removing a class flips which one wins.",
  'hazard: keep the full guard; the .prose overlay in global.css is (0,3,2), and a shorter selector loses to it silently.',
  'hazard: without this rule the page scrolls sideways at 320px.',
  "hazard: this keeps the box's size when the script runs, so the page cannot shift under the reader.",
  "hazard: global.css's reduced-motion block misses a progress bar's fill; these rules stop its animation.",
  'hazard: keep one grid for all rows; per-row grids size their own tracks, so a 99 and a 100 draw the same length.',
  'hazard: this ladder has one class per percent hourlySeries() returns, 0 and 4 to 82; change both.',
  'hazard: hide the per-bar counts with these sr-only rules, never display: none; screen readers still read each count.',
  'hazard: the responsive rules restructure rows, never cells, so the markup stays a four-column table.',
  'hazard: an empty tick keeps its column open; without min-height the labelled ticks drift off their bars.',
  'hazard: an empty confirmation takes no space; the script writes textContent only, so :empty is exact.',
  'hazard: keep this rule after the display rules, and set no display on .list-row in retro.css, or filtered rows stay visible.',
  'hazard: these rules take two classes to outrank the shared .rd-hero rule; with one class they lose silently.',
  'hazard: keep the filing card dashed and cream; solid maroon reads as the error state.',
  "hazard: this is the idle form's height; measure both states again when the copy changes.",
  'hazard: FILL_MAX_CHARS in src/lib/title-fill.mjs assumes this 34px floor at 320px; change both.',
  'hazard: keep the wired flag; each astro:page-load run would otherwise bind a second listener.',
  'hazard: count once per document load; astro:page-load also fires on every soft navigation.',
  'hazard: keep the length check; with one member the loop below never ends.',
  "hazard: read latest on page one only; page.data[0] on a later page is that page's newest entry.",
  "hazard: keep these h2s outside the .prose divs; inside one, retro's .prose h2 rule styles them twice.",
  'hazard: keep tabindex on the table; below 720px it is a scroll region a keyboard must reach.',
  'hazard: the controls ship disabled and the script enables them, so with JavaScript off the form looks unusable.',
  'hazard: scripts/lib/html-to-markdown.mjs selects this class to build the .md twins; rename both.',
  'hazard: keep this over-length check; sign_guestbook clamps to MESSAGE_MAX too, so the form refuses what the tool would cut.',
  'hazard: keep the form above the entries; a new entry is prepended, and above the form it would move the form.',
  'hazard: keep the registered flag; each astro:page-load run would otherwise register the tools again.',
  'hazard: ship pills at the schema default; with JavaScript off the example value shows a false state.',
  'hazard: keep this description between 120 and 155 characters.',
  'hazard: ship every control disabled; if the script fails, no control looks live and does nothing.',
  'hazard: add role="status" after the idle text is set, or the load swap is announced.',
  'hazard: skip a non-finite number; the snippet would print null, which nobody can paste.',
  'hazard: flag each element, never window; a soft navigation back brings fresh DOM to wire.',
  'hazard: keep the appearance listener; the footer toggle and agents change the mode without the pills.',
  "hazard: the page's script finds these controls by class and data- attribute; rename both together.",
  'hazard: keep scrollLabel on this table; it makes the wrapper a keyboard-reachable scroll region.',
  'hazard: keep these two --json overrides; the shipped values were tuned for a different ground.',
  'hazard: keep overflow-wrap on th too; fixed columns otherwise spill header words past the page.',
  'hazard: keep tabindex on the output pane; its max-height makes it a scroll region.',
  'hazard: keep auto layout and max-content below 720px; without them cell words break at 320px.',
  'hazard: a GET never visits the audited site; link-preview bots follow report URLs.',
  'hazard: never add /audit to the on-demand paths; they strip the query string, which is the report.',
  'hazard: a GET that finds nothing renders no message about retention, expiry or other callers.',
  'hazard: each failure answers with its own status code, never 200.',
  "hazard: never log the caller's IP address.",
  'hazard: rate-limit before the audit; a refused caller must cost the target site nothing.',
  "hazard: keep the runner's tool.activityId; a rebuilt one names the wrong hour across a boundary.",
  'hazard: cache the bare form here only; a filled form and the error states must not be held at the edge.',
  'hazard: keep the VERCEL check; a deployment must never publish the invented fixture report.',
  'hazard: cache a report only to the end of its hour; Run again appears then.',
  'hazard: the title names the outcome; a screen reader announces it after the form post.',
  'hazard: keep the query on the markdown link; on this page the query is the report.',
  "hazard: keep a report noindex; it is a verdict on somebody else's site.",
  "hazard: post to /audit/ with the slash; the middleware's slash redirect can lose a POST.",
  'hazard: these tool attributes register a WebMCP tool; leave the Run again form without them.',
  'hazard: keep data-astro-reload; after a router submit, back can kill a Chrome tab with WebMCP.',
  'hazard: ship the status region empty in the markup; a region inserted late is not announced.',
  'hazard: never animate this line; the axe CLI reads text mid-fade and fails contrast.',
  'hazard: author this as a bundled Astro script; the CSP blocks an unhashed inline one.',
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
