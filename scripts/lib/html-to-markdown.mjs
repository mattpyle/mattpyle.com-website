// Build-time HTML -> Markdown conversion for pages without a curated `.md` sibling.
//
// The extraction is deliberately generic: take the `main` landmark, drop the things that
// are not content anywhere on the site, convert. When converted output picks up noise, the
// fix belongs in a rule here, not in a per-page exception — a whitelist is exactly what
// this feature exists to avoid.

import domino from '@mixmark-io/domino';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';

// Not content in any appearance: behaviour, presentation, and the noscript twin of
// something already in the DOM.
const NON_CONTENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

// Interactive controls are affordances, not content: markdown has nothing to click, so a
// stranded "Run tool" or a filter row reading "ALL LIVE IN PROGRESS ARCHIVED" is pure noise
// to a reader who only has the text. Their surrounding prose stays.
const CONTROL_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DIALOG']);

// External links carry this hint in an `.sr-only` span. It tells a screen-reader user about
// browser behaviour, and markdown has no tab to open, so in link text it is noise an agent
// quotes back. Only this exact text goes: other `.sr-only` text (a visually hidden heading,
// a table caption) is content to a reader who only has the text, and stays.
const NEW_TAB_HINT = '(opens in a new tab)';

// Retro-only furniture (the marquee, the under-construction badge, the guest book, the web
// ring) sits in the DOM on every render and is hidden by CSS in modern. `.retro-furniture`
// is the single class that marks all of it, so one rule covers every piece, present and
// future. Decorative and hidden nodes go the same way.
//
// `.retro-skin` is the second half of a pattern the site no longer uses. A page converted for the
// redesign used to ship BOTH trees and let CSS choose: the modern one, and a legacy copy marked
// `.retro-skin` that retro.css hid in modern. Converted whole, that served the page twice in
// different words, which is the opposite of what the `.md` sibling is for. Every surface ships one
// tree as of 2026-08-30 and no markup carries the class, so this rule now matches nothing — it is
// kept as a cheap guard rather than removed, on the same terms as the `.retro-furniture` rule
// beside it.
function isDroppable(element) {
  if (NON_CONTENT_TAGS.has(element.tagName)) return true;
  if (CONTROL_TAGS.has(element.tagName)) return true;
  if (element.classList?.contains('retro-furniture')) return true;
  if (element.classList?.contains('retro-skin')) return true;
  if (element.hasAttribute('hidden')) return true;
  if (element.getAttribute('aria-hidden') === 'true') return true;
  if (
    element.classList?.contains('sr-only') &&
    element.textContent.replace(/\s+/g, ' ').trim() === NEW_TAB_HINT
  ) {
    return true;
  }
  return false;
}

/**
 * Inner HTML of the `main` landmark. Only one `main` is legal per document and
 * Layout.astro emits exactly one, so the greedy match cannot straddle two.
 * @param {string} html
 * @returns {string | null}
 */
export function extractMain(html) {
  const match = html.match(/<main\b[^>]*>([\s\S]*)<\/main>/i);
  return match ? match[1] : null;
}

/**
 * Title and metadata a converted page carries in frontmatter. Read from the document head,
 * which every page fills via Layout.astro, rather than guessed from the content.
 * @param {string} html
 */
export function extractMetadata(html) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
  const description = html.match(/<meta\s+name="description"\s+content="([^"]*)"/i)?.[1];
  const canonical = html.match(/<link\s+rel="canonical"\s+href="([^"]*)"/i)?.[1];
  return {
    title: title ? decodeEntities(title) : undefined,
    description: description ? decodeEntities(description) : undefined,
    canonical,
  };
}

/** @param {string} value */
function decodeEntities(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
}

// domino's HTMLCollection/NodeList are array-likes, not iterables, and both walks below
// mutate the tree as they go — so snapshot to a real array first, always.
const asArray = (collection) => Array.prototype.slice.call(collection);

// Astro emits markup with no whitespace between sibling elements, and this site leans on
// spans that CSS lays out as blocks (the changelog log-list rows are the worst case: date,
// type pill and title are three adjacent spans). Converted naively those concatenate into
// "02 AUG 2026featureA guest book an agent can sign". Separating adjacent element siblings
// with a space is the CSS-agnostic fix — turndown collapses it away wherever the elements
// really were blocks. Code is exempt: whitespace there is content.
function separateAdjacentElements(node) {
  if (node.tagName === 'PRE' || node.tagName === 'CODE') return;

  for (const child of asArray(node.children)) separateAdjacentElements(child);

  let previous = null;
  for (const child of asArray(node.childNodes)) {
    if (child.nodeType === 3 /* text */) {
      if (child.data.trim() !== '') previous = child;
      else previous = null;
      continue;
    }
    if (child.nodeType !== 1 /* element */) continue;
    if (previous && previous.nodeType === 1) {
      node.insertBefore(node.ownerDocument.createTextNode(' '), child);
    }
    previous = child;
  }
}

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DIV', 'DL', 'FIELDSET', 'FIGURE', 'FOOTER',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'OL', 'P', 'PRE', 'SECTION',
  'TABLE', 'UL',
]);

// Card-shaped links — the changelog rows, the build cards — are a single `<a>` wrapped
// around a heading and paragraphs. Markdown has no such construct: turndown emits the label
// across several lines and no parser reads it back as a link, so the destination is lost.
// The fix is to push the anchor down onto the heading, which is the shape the writing index
// already uses and the one that round-trips. Links with only inline content are untouched.
// The writing rows and project cards have no heading: their titles are spans. Promote the
// title span to an h3 carrying the link, and keep the rest of the card in a div so each card
// stays its own block rather than running into the next one.
const CARD_TITLE_SELECTOR = '.list-row-title, .card-name';

function hoistTitleLink(anchor, href, document) {
  if (anchor.querySelector('h1, h2, h3, h4, h5, h6')) return false;
  const title = asArray(anchor.querySelectorAll(CARD_TITLE_SELECTOR))[0];
  if (!title) return false;

  const heading = document.createElement('h3');
  const inner = document.createElement('a');
  inner.setAttribute('href', href);
  while (title.firstChild) inner.appendChild(title.firstChild);
  heading.appendChild(inner);
  title.parentNode.replaceChild(heading, title);

  const card = document.createElement('div');
  while (anchor.firstChild) card.appendChild(anchor.firstChild);
  anchor.parentNode.replaceChild(card, anchor);
  return true;
}

function hoistBlockLinks(root) {
  for (const anchor of asArray(root.getElementsByTagName('a'))) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    const document = anchor.ownerDocument;
    if (hoistTitleLink(anchor, href, document)) continue;
    if (!asArray(anchor.getElementsByTagName('*')).some((el) => BLOCK_TAGS.has(el.tagName))) continue;

    const heading = asArray(anchor.querySelectorAll('h1, h2, h3, h4, h5, h6'))[0];
    if (!heading) continue;

    const inner = document.createElement('a');
    inner.setAttribute('href', href);
    while (heading.firstChild) inner.appendChild(heading.firstChild);
    heading.appendChild(inner);

    // Unwrap the outer anchor: its remaining children become siblings where they stood.
    const parent = anchor.parentNode;
    while (anchor.firstChild) parent.insertBefore(anchor.firstChild, anchor);
    parent.removeChild(anchor);
  }
}

// The gfm plugin converts a table only when its first row is a heading row, and keeps every
// other table as raw HTML, scoped-style attributes and all. A row-header table (no `thead`,
// each row one `th` then one `td`) is a list of labelled facts, and markdown has a shape for
// that: one `**Label:** value` item per row. The caption is content and goes ahead of the
// list as a paragraph. Any other table without a heading row is left to the plugin.
function isRowHeaderTable(table) {
  if (asArray(table.children).some((child) => child.tagName === 'THEAD')) return false;
  const rows = asArray(table.rows);
  if (rows.length === 0) return false;
  return rows.every((row) => {
    const cells = asArray(row.children);
    return cells.length === 2 && cells[0].tagName === 'TH' && cells[1].tagName === 'TD';
  });
}

function listRowHeaderTables(root) {
  for (const table of asArray(root.getElementsByTagName('table'))) {
    if (!isRowHeaderTable(table)) continue;

    const document = table.ownerDocument;
    const list = document.createElement('ul');
    for (const row of asArray(table.rows)) {
      const [header, cell] = asArray(row.children);
      const label = document.createElement('strong');
      while (header.firstChild) label.appendChild(header.firstChild);
      label.appendChild(document.createTextNode(':'));

      const item = document.createElement('li');
      item.appendChild(label);
      item.appendChild(document.createTextNode(' '));
      while (cell.firstChild) item.appendChild(cell.firstChild);
      list.appendChild(item);
    }

    const parent = table.parentNode;
    const caption = asArray(table.children).find((child) => child.tagName === 'CAPTION');
    if (caption) {
      const paragraph = document.createElement('p');
      while (caption.firstChild) paragraph.appendChild(caption.firstChild);
      parent.insertBefore(paragraph, table);
    }
    parent.insertBefore(list, table);
    parent.removeChild(table);
  }
}

// A table with a heading row keeps its `caption` as the name of the table. The gfm plugin has
// no place for one, so it ends up inside the table or is lost. A caption is content: it goes
// ahead of the table as a paragraph, the way a row-header table's caption does above.
function captionsAheadOfTables(root) {
  for (const table of asArray(root.getElementsByTagName('table'))) {
    const caption = asArray(table.children).find((child) => child.tagName === 'CAPTION');
    if (!caption) continue;
    const paragraph = table.ownerDocument.createElement('p');
    while (caption.firstChild) paragraph.appendChild(caption.firstChild);
    table.parentNode.insertBefore(paragraph, table);
    table.removeChild(caption);
  }
}

// A `dl` of short facts, such as a fix's "fixed" date and "type", is a list of one-line
// items: `term: value`. Turndown has no rule for a `dl`, so each `dt` and `dd` came out as
// a paragraph of its own and the value drifted away from its name. A `dl` whose terms or
// descriptions run to prose is left to turndown, because a sentence does not read as a fact.
const FACT_MAX_CHARS = 60;

function factPairs(dl) {
  const pairs = [];
  const groups = asArray(dl.children).flatMap((child) => (child.tagName === 'DIV' ? asArray(child.children) : [child]));
  let term = null;
  for (const child of groups) {
    if (child.tagName === 'DT') {
      if (term) return null;
      term = child;
    } else if (child.tagName === 'DD') {
      if (!term) return null;
      pairs.push([term, child]);
      term = null;
    } else {
      return null;
    }
  }
  if (term || pairs.length === 0) return null;
  return pairs;
}

function listFactLists(root) {
  for (const dl of asArray(root.getElementsByTagName('dl'))) {
    const pairs = factPairs(dl);
    if (!pairs) continue;
    const short = pairs.every(([dt, dd]) =>
      [dt, dd].every((el) => el.textContent.replace(/\s+/g, ' ').trim().length <= FACT_MAX_CHARS && el.querySelector('p, ul, ol, pre, table, div, h1, h2, h3, h4, h5, h6') == null));
    if (!short) continue;

    const document = dl.ownerDocument;
    const list = document.createElement('ul');
    for (const [dt, dd] of pairs) {
      const item = document.createElement('li');
      while (dt.firstChild) item.appendChild(dt.firstChild);
      item.appendChild(document.createTextNode(': '));
      while (dd.firstChild) item.appendChild(dd.firstChild);
      list.appendChild(item);
    }
    dl.parentNode.insertBefore(list, dl);
    dl.parentNode.removeChild(dl);
  }
}

// The page's own markdown file, read from its `<link rel="alternate" type="text/markdown">`.
// A link to it inside the twin leads nowhere, so `dropSelfLinks` removes it.
function ownMarkdownPath(html) {
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\btype="text\/markdown"/i.test(tag)) continue;
    const href = tag.match(/\bhref="([^"]*)"/i)?.[1];
    if (!href) continue;
    try {
      return new URL(decodeEntities(href), 'https://placeholder.invalid').pathname;
    } catch {
      return null;
    }
  }
  return null;
}

function dropSelfLinks(root, path) {
  if (!path) return;
  for (const anchor of asArray(root.getElementsByTagName('a'))) {
    const href = anchor.getAttribute('href');
    if (!href) continue;
    try {
      if (new URL(href, 'https://placeholder.invalid').pathname === path) anchor.remove();
    } catch {
      // not a URL: keep it
    }
  }
}

function prune(node) {
  for (const child of asArray(node.children)) {
    if (isDroppable(child)) child.remove();
    else prune(child);
  }
}

function createService() {
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    hr: '---',
    emDelimiter: '_',
  });
  service.use(gfm);
  return service;
}

const service = createService();

/**
 * Convert one built page to its markdown representation. Returns null when the page has no
 * `main` landmark or nothing survives extraction, which is the caller's signal that the
 * page is not convertible.
 * @param {string} html
 * @returns {string | null}
 */
export function pageToMarkdown(html) {
  const main = extractMain(html);
  if (main === null) return null;

  const document = domino.createDocument(`<div id="main-content">${main}</div>`, true);
  const root = document.getElementById('main-content');
  prune(root);
  dropSelfLinks(root, ownMarkdownPath(html));
  hoistBlockLinks(root);
  listRowHeaderTables(root);
  captionsAheadOfTables(root);
  listFactLists(root);
  separateAdjacentElements(root);

  const body = service.turndown(root).trim();
  if (!body) return null;

  const { title, description, canonical } = extractMetadata(html);
  const frontmatter = ['---'];
  if (title) frontmatter.push(`title: ${JSON.stringify(title)}`);
  if (description) frontmatter.push(`description: ${JSON.stringify(description)}`);
  if (canonical) {
    frontmatter.push(`canonical: ${canonical}`);
    frontmatter.push(`source: ${canonical}`);
  }
  frontmatter.push('---');

  return `${frontmatter.join('\n')}\n\n${body}\n`;
}
