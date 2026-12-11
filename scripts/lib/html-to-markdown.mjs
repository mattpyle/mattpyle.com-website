import domino from '@mixmark-io/domino';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { CARD_TITLE_SELECTOR } from '../../src/lib/card-titles.mjs';

const NON_CONTENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

const CONTROL_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'DIALOG']);

const NEW_TAB_HINT = '(opens in a new tab)';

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
 * @param {string} html
 * @returns {string | null}
 */
export function extractMain(html) {
  const match = html.match(/<main\b[^>]*>([\s\S]*)<\/main>/i);
  return match ? match[1] : null;
}

/** @param {string} html */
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

const asArray = (collection) => Array.prototype.slice.call(collection);

function separateAdjacentElements(node) {
  if (node.tagName === 'PRE' || node.tagName === 'CODE') return;

  for (const child of asArray(node.children)) separateAdjacentElements(child);

  let previous = null;
  for (const child of asArray(node.childNodes)) {
    if (child.nodeType === 3) {
      if (child.data.trim() !== '') previous = child;
      else previous = null;
      continue;
    }
    if (child.nodeType !== 1) continue;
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

    const parent = anchor.parentNode;
    while (anchor.firstChild) parent.insertBefore(anchor.firstChild, anchor);
    parent.removeChild(anchor);
  }
}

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
      if (new URL(href, 'https://placeholder.invalid').pathname !== path) continue;
    } catch {
      continue;
    }
    const parent = anchor.parentNode;
    anchor.remove();
    if (parent && holdsOnlyLabels(parent)) parent.remove();
  }
}

const LABEL_CLASS = /(?:^|[\s-])label(?:\s|$)/;

function holdsOnlyLabels(element) {
  if (element.id === 'main-content') return false;
  const children = asArray(element.children);
  if (children.length === 0) return false;
  if (!children.every((child) => LABEL_CLASS.test(child.getAttribute('class') ?? ''))) return false;
  return asArray(element.childNodes).every((node) => node.nodeType !== 3 || !node.textContent.trim());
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
