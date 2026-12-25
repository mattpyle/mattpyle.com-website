export const READING_BUDGET_CHARS = 8000;

export interface BudgetFigure {
  share: number;
  content: number;
  measured: number;
  total: number;
}

export interface TextBudget extends BudgetFigure {
  region: 'main' | 'article' | null;
  contentStart: number | null;
}

export interface MarkdownBudget extends BudgetFigure {
  frontMatter: number;
  navigationLists: number;
}

export interface ReadingBudget {
  text: { share: number; measured: number };
  markdown: { share: number; measured: number } | null;
}

const DROPPED_ELEMENTS = ['head', 'script', 'style', 'template', 'noscript', 'svg', 'iframe', 'title'];

const BLOCK_TAGS =
  'address|article|aside|blockquote|body|br|caption|dd|details|dialog|div|dl|dt|fieldset|' +
  'figcaption|figure|footer|form|h[1-6]|header|hr|html|legend|li|main|nav|ol|option|p|pre|' +
  'section|summary|table|tbody|td|tfoot|th|thead|tr|ul';

const BLOCK_TAG_PATTERN = new RegExp(`</?(?:${BLOCK_TAGS})\\b[^>]*>`, 'gi');

const LATIN1_ENTITIES =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn ' +
  'sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave ' +
  'Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ' +
  'ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN ' +
  'szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute ' +
  'icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml ' +
  'yacute thorn yuml';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  rarr: '→',
  larr: '←',
  trade: '™',
  ...Object.fromEntries(LATIN1_ENTITIES.split(' ').map((name, i) => [name, String.fromCodePoint(0xa0 + i)])),
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}


function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

function inlineText(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripUntilStable(text: string, pattern: RegExp): string {
  let current = text;
  for (;;) {
    const next = current.replace(pattern, '');
    if (next === current) return current;
    current = next;
  }
}

const RAW_TEXT_ELEMENTS = ['script', 'style'];

function dropUnreadElements(html: string): string {
  let out = stripUntilStable(html, /<!--[\s\S]*?-->/g).replace(/<!--[\s\S]*$/, '');
  for (const name of DROPPED_ELEMENTS) {
    out = stripUntilStable(out, new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?</${name}\\s*>`, 'gi'));
  }
  for (const name of RAW_TEXT_ELEMENTS) {
    out = out.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*$`, 'i'), '');
  }
  return out;
}

function renderFragment(fragment: string): string {
  const linked = fragment
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_, attrs: string, inner: string) => {
      const href = attribute(`<a${attrs}`, 'href');
      const text = inlineText(inner);
      return href === null ? ` ${text} ` : ` [${text}](${href}) `;
    })
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const alt = attribute(tag, 'alt') ?? '';
      const src = attribute(tag, 'src');
      return src === null ? ` ${alt} ` : ` ![${alt}](${src}) `;
    });
  const broken = linked.replace(BLOCK_TAG_PATTERN, '\n').replace(/<[^>]*>/g, ' ');
  return decodeEntities(broken)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

function locateMainContent(
  html: string,
): { region: 'main' | 'article'; innerStart: number; innerEnd: number } | null {
  for (const region of ['main', 'article'] as const) {
    const open = new RegExp(`<${region}\\b[^>]*>`, 'i').exec(html);
    if (!open) continue;
    const innerStart = open.index + open[0].length;
    const close = new RegExp(`</${region}\\s*>`, 'i').exec(html.slice(innerStart));
    const innerEnd = close ? innerStart + close.index : html.length;
    return { region, innerStart, innerEnd };
  }
  return null;
}

export function renderAgentText(html: string): {
  text: string;
  region: 'main' | 'article' | null;
  contentStart: number | null;
  contentLength: number;
} {
  const stripped = dropUnreadElements(html);
  const located = locateMainContent(stripped);
  if (!located) {
    return { text: renderFragment(stripped), region: null, contentStart: null, contentLength: 0 };
  }
  const before = renderFragment(stripped.slice(0, located.innerStart));
  const inside = renderFragment(stripped.slice(located.innerStart, located.innerEnd));
  const after = renderFragment(stripped.slice(located.innerEnd));
  const text = [before, inside, after].filter((part) => part.length > 0).join('\n');
  const contentStart = before.length > 0 ? before.length + 1 : 0;
  return { text, region: located.region, contentStart, contentLength: inside.length };
}

function figure(total: number, content: number): BudgetFigure {
  const measured = Math.min(total, READING_BUDGET_CHARS);
  const clamped = Math.max(0, Math.min(content, measured));
  return {
    share: measured === 0 ? 0 : Math.round((100 * clamped) / measured),
    content: clamped,
    measured,
    total,
  };
}

export function measureTextBudget(html: string): TextBudget {
  const rendered = renderAgentText(html);
  const total = rendered.text.length;
  const measured = Math.min(total, READING_BUDGET_CHARS);
  let content = 0;
  if (rendered.contentStart !== null) {
    const end = Math.min(measured, rendered.contentStart + rendered.contentLength);
    content = Math.max(0, end - rendered.contentStart);
  }
  return { ...figure(total, content), region: rendered.region, contentStart: rendered.contentStart };
}

const LINK_ONLY_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[[^\]]*\]\([^)]*\)\s*$/;

type Range = [start: number, end: number];

function overlap(ranges: Range[], windowEnd: number): number {
  let sum = 0;
  for (const [start, end] of ranges) {
    const clippedEnd = Math.min(end, windowEnd);
    if (clippedEnd > start) sum += clippedEnd - start;
  }
  return sum;
}

export function measureMarkdownBudget(markdown: string): MarkdownBudget {
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const total = text.length;
  const chrome: Range[] = [];

  const frontMatter = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(text);
  const frontMatterLength = frontMatter ? frontMatter[0].length : 0;
  if (frontMatterLength > 0) chrome.push([0, frontMatterLength]);

  let navigationLists = 0;
  let blockStart: number | null = null;
  let blockLines: string[] = [];
  let offset = frontMatterLength;
  const closeBlock = (end: number) => {
    if (blockStart !== null && blockLines.every((line) => LINK_ONLY_ITEM.test(line))) {
      navigationLists += 1;
      chrome.push([blockStart, end]);
    }
    blockStart = null;
    blockLines = [];
  };
  for (const line of text.slice(frontMatterLength).split('\n')) {
    const lineEnd = offset + line.length;
    if (line.trim().length === 0) {
      closeBlock(offset);
    } else {
      if (blockStart === null) blockStart = offset;
      blockLines.push(line);
    }
    offset = lineEnd + 1;
  }
  closeBlock(total);

  const measured = Math.min(total, READING_BUDGET_CHARS);
  const content = measured - overlap(chrome, measured);
  return { ...figure(total, content), frontMatter: frontMatterLength, navigationLists };
}

export function measureReadingBudget(page: { html: string; markdown: string | null }): {
  text: TextBudget;
  markdown: MarkdownBudget | null;
  budget: ReadingBudget;
} {
  const text = measureTextBudget(page.html);
  const markdown = page.markdown === null ? null : measureMarkdownBudget(page.markdown);
  return {
    text,
    markdown,
    budget: {
      text: { share: text.share, measured: text.measured },
      markdown: markdown === null ? null : { share: markdown.share, measured: markdown.measured },
    },
  };
}

const digits = new Intl.NumberFormat('en-US');

export function describeFigure(fig: BudgetFigure): string {
  if (fig.total > READING_BUDGET_CHARS) {
    return `${fig.share}% of the first ${digits.format(READING_BUDGET_CHARS)} characters`;
  }
  return `${fig.share}% of all ${digits.format(fig.total)} characters (the whole page, shorter than ${digits.format(READING_BUDGET_CHARS)})`;
}
