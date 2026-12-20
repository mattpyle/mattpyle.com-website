#!/usr/bin/env node

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alignChildren } from './lib/style-diff.mjs';

export const BYPASS_HEADER = 'x-vercel-protection-bypass';
export const BYPASS_ENV = 'VERCEL_AUTOMATION_BYPASS_SECRET';
export const ORIGIN_ENV = { preview: 'REVIEW_PREVIEW_ORIGIN', base: 'REVIEW_BASE_ORIGIN' };
export const LOOK_DIR_ENV = 'REVIEW_LOOK_DIR';
export const PROJECT_PREVIEW_HOST = /^mattpyle-com-website-[a-z0-9]+-mattpyles-projects\.vercel\.app$/;

export const WIDTHS = [390, 1280];
export const TEXT_WIDTH = 1280;
export const REPORT_LINES_MAX = 400;
export const HIT_MIN = 24;
export const CROPS_MAX = 6;
export const STYLE_PROPS = [
  'display',
  'position',
  'float',
  'flex-direction',
  'flex-wrap',
  'gap',
  'grid-template-columns',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'white-space',
  'text-align',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
];

const REDIRECTS_MAX = 10;
const PIXEL_GAP = 8;
const BANDS_MAX = 8;
const USAGE = 'Usage: node review-look.mjs <path> [<path> ...], each path starting with /. Each path is measured on the base and the preview, at 390 and 1280 px.';

/**
 * @param {string} origin
 */
export function sendsBypass(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.port === '' && PROJECT_PREVIEW_HOST.test(url.hostname);
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const refusals = [];
  const paths = [];
  let probe = false;
  for (const arg of argv) {
    if (arg === '--probe') probe = true;
    else if (arg.startsWith('--')) refusals.push(`${arg}: the only option is --probe`);
    else if (!arg.startsWith('/') || arg.startsWith('//') || arg.includes('\\')) refusals.push(`${arg}: a path starts with one /`);
    else paths.push(arg);
  }
  return { paths, probe, refusals };
}

/**
 * @param {string} path
 */
export function slugFor(path) {
  const slug = path.replace(/[#?].*$/, '').replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9]+/g, '-');
  return slug === '' ? 'home' : slug.slice(0, 80);
}

/**
 * @param {string} path
 */
export function reportFileFor(path) {
  return `${slugFor(path)}.report.txt`;
}

/**
 * @param {string} origin
 * @param {string | undefined} secret
 * @param {typeof fetch} base
 * @returns {typeof fetch}
 */
export function originFetch(origin, secret, base = fetch) {
  const allowed = new URL(origin).origin;
  const bypass = secret && sendsBypass(allowed) ? secret : null;
  return /** @type {typeof fetch} */ (
    async (input, init = {}) => {
      let url = new URL(String(input));
      for (let hop = 0; ; hop++) {
        if (url.origin !== allowed) throw new Error(`refused ${url.origin}: only ${allowed} is reached`);
        const headers = new Headers(init.headers);
        if (bypass) headers.set(BYPASS_HEADER, bypass);
        const res = await base(url, { ...init, headers, redirect: 'manual' });
        const location = res.headers.get('location');
        if (res.status < 300 || res.status > 399 || !location || hop >= REDIRECTS_MAX) return res;
        url = new URL(location, url);
      }
    }
  );
}

function segment(node, siblings) {
  if (node.id) return `${node.tag}#${node.id}`;
  const same = siblings.filter((s) => s.tag === node.tag);
  return same.length > 1 ? `${node.tag}:nth-of-type(${same.indexOf(node) + 1})` : node.tag;
}

function named(node, path) {
  return node.classes.length ? `${path}.${node.classes.join('.')}` : path;
}

function moveKey(node) {
  return node.text ? `${node.tag}|${node.href}|${node.text}` : null;
}

function descendants(node, path, out = []) {
  out.push({ node, path });
  for (const child of node.children) descendants(child, `${path} > ${segment(child, node.children)}`, out);
  return out;
}

const near = (x, y) => Math.abs(x - y) <= 1;

/**
 * @param {any} before
 * @param {any} after
 */
export function diffTrees(before, after) {
  const records = [];
  const removed = [];
  const inserted = [];

  function compare(b, a, path, moved) {
    const [bx, by, bw, bh] = b.box;
    const [ax, ay, aw, ah] = a.box;
    const sized = !near(bw, aw) || !near(bh, ah);
    const relined = Array.isArray(b.lines) && Array.isArray(a.lines) && b.lines.join('\n') !== a.lines.join('\n');
    const label = named(a, path);
    if (sized) records.push({ kind: 'size', path: label, before: `${bw}x${bh}`, after: `${aw}x${ah}` });
    else if (!near(bx, ax) || !near(by, ay)) records.push({ kind: 'shift', path: label, dx: ax - bx, dy: ay - by });
    if (relined) records.push({ kind: 'lines', path: label, before: b.lines, after: a.lines });
    if (sized || relined || moved) {
      STYLE_PROPS.forEach((prop, i) => {
        if (b.style[i] !== a.style[i]) records.push({ kind: 'style', path: label, prop, before: b.style[i], after: a.style[i] });
      });
    }
    if (a.target && sized) {
      const small = aw < HIT_MIN || ah < HIT_MIN;
      if (small || aw * ah < bw * bh) records.push({ kind: 'target', path: label, before: `${bw}x${bh}`, after: `${aw}x${ah}`, small });
    }
    for (const op of alignChildren(b.children, a.children, b, a)) {
      if (op.type === 'pair') {
        const child = a.children[op.aIdx];
        compare(b.children[op.bIdx], child, `${path} > ${segment(child, a.children)}`, false);
      } else if (op.type === 'wrap') {
        const wrapper = a.children[op.aIdx];
        const wrapPath = `${path} > ${segment(wrapper, a.children)}`;
        records.push({ kind: 'added', path: named(wrapper, wrapPath), note: 'a wrapper' });
        for (const { bIdx, aChildIdx } of op.matches) {
          const child = wrapper.children[aChildIdx];
          compare(b.children[bIdx], child, `${wrapPath} > ${segment(child, wrapper.children)}`, true);
        }
      } else if (op.type === 'unwrap') {
        const wrapper = b.children[op.bIdx];
        records.push({ kind: 'removed', path: named(wrapper, `${path} > ${segment(wrapper, b.children)}`), note: 'a wrapper' });
        for (const { bChildIdx, aIdx } of op.matches) {
          const child = a.children[aIdx];
          compare(wrapper.children[bChildIdx], child, `${path} > ${segment(child, a.children)}`, true);
        }
      } else if (op.type === 'remove') {
        const node = b.children[op.bIdx];
        removed.push({ node, path: `${path} > ${segment(node, b.children)}` });
      } else if (op.type === 'insert') {
        const node = a.children[op.aIdx];
        inserted.push({ node, path: `${path} > ${segment(node, a.children)}` });
      }
    }
  }

  compare(before, after, 'body', false);

  const pool = inserted.flatMap((entry) => descendants(entry.node, entry.path));
  const used = new Set();
  const pairedInserts = new Set();
  for (const gone of removed) {
    const key = moveKey(gone.node);
    const found = key === null ? [] : pool.filter((entry) => !used.has(entry) && moveKey(entry.node) === key);
    if (found.length !== 1) {
      records.push({ kind: 'removed', path: named(gone.node, gone.path) });
      continue;
    }
    used.add(found[0]);
    pairedInserts.add(inserted.find((entry) => found[0].path.startsWith(entry.path)));
    records.push({ kind: 'moved', path: named(gone.node, gone.path), to: found[0].path });
    compare(gone.node, found[0].node, found[0].path, true);
  }
  for (const entry of inserted) records.push({ kind: 'added', path: named(entry.node, entry.path), ...(pairedInserts.has(entry) ? { note: 'holds moved elements' } : {}) });
  return records;
}

/**
 * @param {any} record
 */
export function recordKey(record) {
  return `${record.kind}|${record.path}|${record.prop ?? ''}`;
}

/**
 * @param {any[]} real
 * @param {any[][]} noise
 */
export function stableRecords(real, noise) {
  const unstable = new Set(noise.flat().map(recordKey));
  const kept = real.filter((record) => !unstable.has(recordKey(record)));
  return { kept, dropped: real.length - kept.length };
}

/**
 * @param {string[]} before
 * @param {string[]} after
 */
export function lineDiff(before, after) {
  const m = before.length;
  const n = after.length;
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && before[i] === after[j]) {
      i++;
      j++;
    } else if (j >= n || (i < m && dp[i + 1][j] >= dp[i][j + 1])) out.push(`- ${before[i++]}`);
    else out.push(`+ ${after[j++]}`);
  }
  return out;
}

/**
 * @param {string} text
 * @param {string} origin
 */
export function withoutOrigin(text, origin) {
  const bare = new URL(origin).origin;
  return text.split(bare).join('<origin>').split(encodeURIComponent(bare)).join('<origin>');
}

/**
 * @param {string} text
 */
function textLines(text) {
  return text.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '');
}

/**
 * @param {string} before
 * @param {string} after
 * @param {Array<[string, string]>} noise
 */
export function stableLineDiff(before, after, noise) {
  const masked = (line) => line.slice(2).replace(/\d/g, '#');
  const unstable = new Set(noise.flatMap(([x, y]) => lineDiff(textLines(x), textLines(y)).map(masked)));
  return lineDiff(textLines(before), textLines(after)).filter((line) => !unstable.has(masked(line)));
}

/**
 * @param {any[]} records
 */
export function formatRecords(records) {
  const lines = [];
  const shifts = new Map();
  for (const r of records) {
    if (r.kind === 'shift') {
      const key = `${r.dx},${r.dy}`;
      const group = shifts.get(key) ?? { dx: r.dx, dy: r.dy, count: 0, first: r.path };
      group.count++;
      shifts.set(key, group);
    } else if (r.kind === 'size') lines.push(`${r.path}: box ${r.before} -> ${r.after}`);
    else if (r.kind === 'style') lines.push(`${r.path}: ${r.prop} ${r.before} -> ${r.after}`);
    else if (r.kind === 'lines') lines.push(`${r.path}: ${r.before.length} lines -> ${r.after.length} lines: ${JSON.stringify(r.before)} -> ${JSON.stringify(r.after)}`);
    else if (r.kind === 'target') lines.push(`${r.path}: hit target ${r.before} -> ${r.after}${r.small ? `, under ${HIT_MIN}x${HIT_MIN}` : ', smaller'}`);
    else if (r.kind === 'moved') lines.push(`${r.path}: moved to ${r.to}`);
    else lines.push(`${r.path}: ${r.kind}${r.note ? `, ${r.note}` : ''}`);
  }
  for (const g of shifts.values()) {
    const how = [g.dy ? `${Math.abs(g.dy)} px ${g.dy > 0 ? 'down' : 'up'}` : '', g.dx ? `${Math.abs(g.dx)} px ${g.dx > 0 ? 'right' : 'left'}` : ''].filter(Boolean).join(' and ');
    lines.push(`${g.count} ${g.count === 1 ? 'element' : 'elements'} moved ${how}, the first ${g.first}`);
  }
  return lines;
}

/**
 * @param {string[]} lines
 * @param {number} max
 */
export function capLines(lines, max = REPORT_LINES_MAX) {
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), `… ${lines.length - (max - 1)} lines left out of this report.`];
}

/**
 * @param {{ changedShare: number, bands: Array<[number, number]>, heights: [number, number] } | null} pixels
 * @param {number} noiseShare
 * @param {boolean} explained
 */
export function formatPixels(pixels, noiseShare, explained) {
  if (pixels === null) return ['pixels: not compared'];
  const share = (pixels.changedShare * 100).toFixed(2);
  const bands = pixels.bands.map(([top, bottom]) => `${top}-${bottom}`).join(', ');
  const lines = [`pixels: ${share}% changed${bands ? `, rows ${bands}` : ''}; page height ${pixels.heights[0]} -> ${pixels.heights[1]} px`];
  if (noiseShare > 0) lines.push(`pixels: ${(noiseShare * 100).toFixed(2)}% vary between two loads of one side, so the pixel count is weak here`);
  if (pixels.changedShare > noiseShare && !explained) lines.push('pixels: unexplained visual change: pixels changed and no measurement above explains it');
  return lines;
}

function captureTree(props) {
  for (const animation of document.getAnimations()) {
    try {
      animation.finish();
    } catch {
      animation.cancel();
    }
  }
  const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META']);
  const INLINE = new Set(['SPAN', 'A', 'CODE', 'EM', 'STRONG', 'B', 'I', 'SMALL', 'ABBR', 'TIME', 'BR', 'KBD', 'MARK', 'SUB', 'SUP']);
  const TARGETS = new Set(['A', 'BUTTON', 'SUMMARY', 'INPUT', 'SELECT', 'TEXTAREA']);
  const hint = (el) => {
    const label = el.getAttribute('aria-label') ?? el.getAttribute('data-module') ?? el.getAttribute('aria-labelledby');
    if (label) return `l:${label}`;
    for (const child of el.children) if (/^H[1-4]$/.test(child.tagName)) return `h:${child.id || child.textContent.trim().slice(0, 40)}`;
    return '';
  };
  const lines = (el) => {
    const text = el.textContent.trim();
    if (!text || text.length > 600 || [...el.children].some((c) => !INLINE.has(c.tagName))) return null;
    const out = [];
    let last = null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const words = /\S+/g;
      let m;
      while ((m = words.exec(node.textContent))) {
        const range = document.createRange();
        range.setStart(node, m.index);
        range.setEnd(node, m.index + m[0].length);
        const rect = range.getClientRects()[0];
        if (!rect) continue;
        const top = Math.round(rect.top);
        if (last === null || Math.abs(top - last) > 2) out.push(m[0]);
        else out[out.length - 1] += ` ${m[0]}`;
        last = top;
      }
    }
    return out.length ? out : null;
  };
  const capture = (el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const children = [];
    for (const child of el.children) if (!SKIP.has(child.tagName)) children.push(capture(child));
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: [...el.classList],
      hint: hint(el),
      href: (el.getAttribute('href') ?? '').replace(location.origin, ''),
      text: el.textContent.trim().replace(/\s+/g, ' ').slice(0, 80),
      box: [Math.round(rect.x + scrollX), Math.round(rect.y + scrollY), Math.round(rect.width), Math.round(rect.height)],
      style: props.map((p) => style.getPropertyValue(p)),
      lines: lines(el),
      target: TARGETS.has(el.tagName) || el.getAttribute('role') === 'button',
      children,
    };
  };
  return capture(document.body);
}

async function fencedContext(browser, origin, secret, viewport) {
  const allowed = new URL(origin).origin;
  const bypass = secret && sendsBypass(allowed) ? secret : null;
  const context = await browser.newContext({ serviceWorkers: 'block', viewport, reducedMotion: 'reduce' });
  await context.route('**/*', (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== allowed) return route.abort('blockedbyclient');
    if (!bypass) return route.continue();
    return route.continue({ headers: { ...request.headers(), [BYPASS_HEADER]: bypass } });
  });
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  return context;
}

async function measure(browser, origin, secret, path, width) {
  const context = await fencedContext(browser, origin, secret, { width, height: 900 });
  try {
    const page = await context.newPage();
    const response = await page.goto(new URL(path, origin).href, { waitUntil: 'networkidle', timeout: 60_000 });
    const status = response?.status() ?? 0;
    if (status < 200 || status >= 400) return { status };
    await page.evaluate(() => document.fonts.ready);
    const tree = await page.evaluate(captureTree, STYLE_PROPS);
    const text = withoutOrigin(await page.locator('body').innerText(), origin);
    const aria = withoutOrigin(await page.locator('body').ariaSnapshot(), origin);
    const picture = await page.screenshot({ fullPage: true, animations: 'disabled' });
    return { status, tree, text, aria, picture };
  } finally {
    await context.close();
  }
}

async function twinOf(fetchHere, url) {
  try {
    const res = await fetchHere(url, { headers: { Accept: 'text/markdown' } });
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    return res.ok && type === 'text/markdown' ? withoutOrigin(await res.text(), url) : null;
  } catch {
    return null;
  }
}

function pixelWork(input) {
  const load = (b64) =>
    new Promise((resolveImage, reject) => {
      const img = new Image();
      img.onload = () => resolveImage(img);
      img.onerror = reject;
      img.src = `data:image/png;base64,${b64}`;
    });
  const pixels = (img, w, h) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, w, h).data;
  };
  const crop = (img, [x, y, w, h]) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(img, x, y, w, h, 0, 0, w, h);
    return canvas.toDataURL('image/png').split(',')[1];
  };
  return (async () => {
    const [a, b] = await Promise.all([load(input.a), load(input.b)]);
    const w = Math.min(a.width, b.width);
    const h = Math.min(a.height, b.height);
    const pa = pixels(a, w, h);
    const pb = pixels(b, w, h);
    let changed = 0;
    const rows = [];
    for (let y = 0; y < h; y++) {
      let row = false;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]) > 24) {
          changed++;
          row = true;
        }
      }
      if (row) rows.push(y);
    }
    const area = Math.max(a.width * a.height, b.width * b.height);
    const extra = area - w * h;
    const crops = input.crops.map((c) => ({ before: crop(a, c.before), after: crop(b, c.after) }));
    return { changedShare: (changed + extra) / area, rows, heights: [a.height, b.height], crops };
  })();
}

export function bandsOf(rows, gap = PIXEL_GAP, max = BANDS_MAX) {
  const bands = [];
  for (const y of rows) {
    const last = bands.at(-1);
    if (last && y - last[1] <= gap) last[1] = y;
    else bands.push([y, y]);
  }
  return bands.slice(0, max);
}

/**
 * @param {any[]} records
 * @param {any} before
 * @param {any} after
 * @param {number} width
 */
export function cropsFor(records, before, after, width) {
  const crops = [];
  const seen = new Set();
  for (const record of records) {
    if (crops.length >= CROPS_MAX) break;
    if (!['size', 'lines', 'style', 'target', 'moved'].includes(record.kind)) continue;
    const target = record.kind === 'moved' ? record.to : record.path;
    if (seen.has(target)) continue;
    const b = cropRect(boxAt(before, record.path) ?? boxAt(before, target), width);
    const a = cropRect(boxAt(after, target), width);
    if (!b || !a) continue;
    seen.add(target);
    crops.push({ path: target, before: b, after: a });
  }
  return crops;
}

function boxAt(tree, path) {
  const parts = path.replace(/\.[^\s>]+$/, '').split(' > ').slice(1);
  let node = tree;
  for (const part of parts) {
    const m = part.replace(/\.[^\s]+$/, '').match(/^([a-z0-9-]+)(?:#([^:]+))?(?::nth-of-type\((\d+)\))?$/);
    if (!m) return null;
    const [, tag, id, nth] = m;
    const same = node.children.filter((c) => c.tag === tag && (!id || c.id === id));
    node = same[nth ? Number(nth) - 1 : 0];
    if (!node) return null;
  }
  return node.box;
}

function cropRect(box, width) {
  if (!box) return null;
  const [x, y, w, h] = box;
  if (w <= 0 || h <= 0) return null;
  const pad = 16;
  const left = Math.max(0, x - pad);
  const top = Math.max(0, y - pad);
  return [left, top, Math.min(width - left, w + 2 * pad), h + 2 * pad];
}

async function measurePath(browser, origins, secret, path, folder) {
  const slug = slugFor(path);
  const out = [`page ${path}`, `base ${origins.base}`, `preview ${origins.preview}`, 'Each side was measured twice; a difference that showed between two loads of one side is left out.'];
  for (const width of WIDTHS) {
    const runs = {};
    for (const side of ['base', 'preview']) {
      runs[side] = [];
      for (let n = 0; n < 2; n++) runs[side].push(await measure(browser, origins[side], secret, path, width));
    }
    out.push('', `== ${width} px`);
    const failed = ['base', 'preview'].filter((side) => runs[side].some((run) => !run.tree));
    if (failed.length) {
      out.push(...failed.map((side) => `${side}: HTTP ${runs[side].find((run) => !run.tree).status}, not measured`));
      continue;
    }
    const [b1, b2] = runs.base;
    const [a1, a2] = runs.preview;
    const { kept, dropped } = stableRecords(diffTrees(b1.tree, a1.tree), [diffTrees(b1.tree, b2.tree), diffTrees(a1.tree, a2.tree)]);
    const elements = formatRecords(kept);
    out.push(`elements: ${elements.length ? '' : 'no difference'}${dropped ? ` (${dropped} unstable left out)` : ''}`, ...elements.map((line) => `  ${line}`));
    const sections = [];
    if (width === TEXT_WIDTH) {
      for (const [name, field] of [['visible text', 'text'], ['aria snapshot', 'aria']]) {
        const diff = stableLineDiff(b1[field], a1[field], [[b1[field], b2[field]], [a1[field], a2[field]]]);
        sections.push(diff.length);
        out.push(`${name}: ${diff.length ? '' : 'no difference'}`, ...diff.map((line) => `  ${line}`));
      }
    }
    const crops = cropsFor(kept, b1.tree, a1.tree, width);
    const page = await browser.newPage();
    try {
      const real = await page.evaluate(pixelWork, { a: b1.picture.toString('base64'), b: a1.picture.toString('base64'), crops });
      const noise = await page.evaluate(pixelWork, { a: b1.picture.toString('base64'), b: b2.picture.toString('base64'), crops: [] });
      out.push(...formatPixels({ changedShare: real.changedShare, bands: bandsOf(real.rows), heights: real.heights }, noise.changedShare, kept.length > 0 || sections.some(Boolean)));
      writeFileSync(join(folder, `${slug}-${width}-base.png`), b1.picture);
      writeFileSync(join(folder, `${slug}-${width}-preview.png`), a1.picture);
      real.crops.forEach((crop, i) => {
        const name = `${slug}-${width}-crop-${i + 1}`;
        writeFileSync(join(folder, `${name}-base.png`), Buffer.from(crop.before, 'base64'));
        writeFileSync(join(folder, `${name}-preview.png`), Buffer.from(crop.after, 'base64'));
        out.push(`crop ${i + 1}: ${crops[i].path}: ${join(folder, `${name}-base.png`)} and ${join(folder, `${name}-preview.png`)}`);
      });
    } finally {
      await page.close();
    }
  }
  const twins = {};
  for (const side of ['base', 'preview']) {
    const fetchHere = originFetch(origins[side], secret);
    const url = new URL(path, origins[side]).href;
    twins[side] = [await twinOf(fetchHere, url), await twinOf(fetchHere, url)];
  }
  out.push('');
  if (twins.base[0] === null || twins.preview[0] === null) out.push(`markdown twin: not compared (base ${twins.base[0] === null ? 'none' : 'served'}, preview ${twins.preview[0] === null ? 'none' : 'served'})`);
  else {
    const noise = ['base', 'preview'].filter((side) => twins[side][1] !== null).map((side) => [twins[side][0], twins[side][1]]);
    const diff = stableLineDiff(twins.base[0], twins.preview[0], noise);
    out.push(`markdown twin: ${diff.length ? '' : 'no difference'}`, ...diff.map((line) => `  ${line}`));
  }
  return capLines(out);
}

async function main() {
  const { paths, probe, refusals } = parseArgs(process.argv.slice(2));
  if (probe) {
    await import('playwright');
    console.log('review-look: playwright loads');
    return 0;
  }
  for (const line of refusals) console.log(line);
  if (paths.length === 0) {
    console.log(USAGE);
    return 1;
  }
  const origins = { base: process.env[ORIGIN_ENV.base], preview: process.env[ORIGIN_ENV.preview] };
  if (!origins.preview || !origins.base) {
    console.log('This review has no preview to measure, so read the change from the tree.');
    return 1;
  }
  const secret = process.env[BYPASS_ENV];
  const folder = process.env[LOOK_DIR_ENV] ?? join(process.cwd(), '.review-look');
  mkdirSync(folder, { recursive: true });
  const { chromium } = await import('playwright');
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  let failed = refusals.length > 0;
  try {
    for (const path of paths) {
      try {
        const report = await measurePath(browser, origins, secret, path, folder);
        const file = join(folder, reportFileFor(path));
        writeFileSync(file, `${report.join('\n')}\n`);
        console.log(report.join('\n'));
        console.log(`(report saved as ${file})\n`);
      } catch (error) {
        failed = true;
        console.log(`${path}: not measured: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
      }
    }
  } finally {
    await browser.close();
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
