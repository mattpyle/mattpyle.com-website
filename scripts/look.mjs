#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { closeSync, createWriteStream, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { markdownSiblingFor } from '../src/lib/markdown-negotiation.mjs';
import { checkoutRegistry, startServer } from './lib/preview-servers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const WIDTHS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

const TEXT_WIDTH = 1280;

const FIND_MAX = 200;

const USAGE =
  'Usage: npm run look -- [--baseline] [--label <name>] <path> [--find "<text>"] [<path> [--find "<text>"] ...], each path starting with /';

const CANNOT_SHOW = [
  'Not shown: the edge middleware (no Accept negotiation, no /builds redirect, no Link header, no trailing-slash 308).',
  'Not shown: the retro appearance; pictures are the modern appearance.',
  `Text and HTML: saved at desktop width (${TEXT_WIDTH} px) only, so text or markup only at phone width is in the pictures, not in the .txt or .html.`,
];

/**
 * @param {unknown} path
 */
export function pathRefusal(path) {
  if (typeof path === 'string' && /^[A-Za-z]:[\\/]/.test(path)) {
    return 'a path must start with /; a drive letter means Git Bash rewrote it, so run the command again with MSYS_NO_PATHCONV=1';
  }
  if (typeof path !== 'string' || !path.startsWith('/')) return 'a path must start with /';
  if (path.startsWith('//')) return 'a path must not start with //';
  if (path.includes('\\')) return 'a path must not hold a backslash';
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'a path must not hold control characters';
  const origin = 'http://127.0.0.1:9';
  let url;
  try {
    url = new URL(path, origin);
  } catch {
    return 'a path must parse as a URL path';
  }
  if (url.origin !== origin) return 'a path must stay on the local server';
  return null;
}

/**
 * @param {unknown} text
 */
export function findRefusal(text) {
  if (typeof text !== 'string' || text.trim() === '') return '--find needs some text';
  if (text.length > FIND_MAX) return `--find text must be at most ${FIND_MAX} characters`;
  if (/[\u0000-\u001f\u007f]/.test(text)) return '--find text must not hold control characters';
  return null;
}

/**
 * @param {string} aim
 */
export function findPattern(aim) {
  const text = aim.trim();
  let source = '';
  for (let i = 0; i < text.length; ) {
    const rest = text.slice(i);
    const space = /^\s+/.exec(rest);
    const dashes = /^(?:-{1,3}|[\u2013\u2014])/.exec(rest);
    if (space) {
      source += '\\s+';
      i += space[0].length;
    } else if (rest.startsWith('...') || rest[0] === '\u2026') {
      source += '(?:\\.\\.\\.|\u2026)';
      i += rest[0] === '\u2026' ? 1 : 3;
    } else if (dashes) {
      source += '(?:---|--|[-\u2013\u2014])';
      i += dashes[0].length;
    } else if ("'\u2018\u2019".includes(rest[0])) {
      source += "['\u2018\u2019]";
      i += 1;
    } else if ('"\u201c\u201d'.includes(rest[0])) {
      source += '["\u201c\u201d]';
      i += 1;
    } else {
      source += rest[0].replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(source, 'i');
}

/**
 * @param {string} text
 */
function removeTags(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '<') {
      let j = i + 1;
      if (text[j] === '/') j += 1;
      if (j < text.length && /[A-Za-z]/.test(text[j])) {
        let k = j + 1;
        while (k < text.length && text[k] !== '<' && text[k] !== '>') k += 1;
        if (text[k] === '>') {
          i = k + 1;
          continue;
        }
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/**
 * @param {string} aim
 */
export function stripMarkup(aim) {
  let text = aim;
  let before;
  do {
    before = text;
    text = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
    text = removeTags(text);
    text = text.replace(/`/g, '');
    text = text.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '$1');
    text = text.replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, '$1$2');
  } while (text !== before);
  return text;
}

/**
 * @param {unknown} label
 */
export function labelRefusal(label) {
  if (typeof label !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(label)) {
    return '--label must be 1 to 32 lower-case letters, digits or hyphens, starting with a letter or digit';
  }
  return null;
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {{ path: string, find: string | null }[]} */
  const aims = [];
  /** @type {string[]} */
  const refusals = [];
  /** @type {string | null} */
  let label = null;
  let baseline = false;
  /** @type {{ path: string, find: string | null } | null} */
  let last = null;
  let lastRefused = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--baseline') {
      if (baseline) refusals.push('--baseline: refused, give it once.');
      baseline = true;
    } else if (arg === '--label') {
      const value = argv[++i];
      const refusal = labelRefusal(value);
      if (refusal) refusals.push(`--label ${value ?? ''}: refused, ${refusal}.`);
      else if (label !== null) refusals.push('--label: refused, give it once.');
      else label = value;
    } else if (arg === '--find') {
      const value = argv[++i];
      const refusal = findRefusal(value);
      if (refusal) refusals.push(`--find ${JSON.stringify(value ?? '')}: refused, ${refusal}.`);
      else if (lastRefused) continue;
      else if (!last) refusals.push(`--find ${JSON.stringify(value)}: refused, it needs a path before it.`);
      else if (last.find !== null) refusals.push(`--find ${JSON.stringify(value)}: refused, one --find per path; name the path again.`);
      else last.find = value;
    } else if (arg.startsWith('--')) {
      refusals.push(`${arg}: refused, the options are --baseline, --label and --find.`);
    } else {
      const refusal = pathRefusal(arg);
      if (refusal) {
        refusals.push(`${JSON.stringify(arg)}: refused, ${refusal}.`);
        last = null;
        lastRefused = true;
      } else {
        last = { path: arg, find: null };
        lastRefused = false;
        aims.push(last);
      }
    }
  }
  return { label: label ?? (baseline ? 'before' : null), baseline, aims, refusals };
}

export function slugFor(path) {
  const { pathname, hash } = new URL(path, 'http://127.0.0.1');
  const slug = `${pathname}${hash ? `-${hash.slice(1)}` : ''}`
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/-+$/, '');
  return slug || 'index';
}

const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'base', 'blockquote', 'body', 'caption', 'col', 'colgroup', 'dd',
  'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'li', 'link',
  'main', 'meta', 'nav', 'noscript', 'ol', 'p', 'pre', 'script', 'section', 'style', 'summary',
  'table', 'tbody', 'td', 'template', 'tfoot', 'th', 'thead', 'title', 'tr', 'ul',
]);

const RAW_TAGS = new Set(['pre', 'script', 'style', 'textarea']);

const TAG = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/**
 * @param {string} html
 */
export function readableHtml(html) {
  let out = '';
  let at = 0;
  let afterTag = false;
  let afterBlock = false;
  const lower = html.toLowerCase();
  TAG.lastIndex = 0;
  for (let match = TAG.exec(html); match; match = TAG.exec(html)) {
    const tag = match[0];
    const gap = html.slice(at, match.index);
    const name = /^<\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag)?.[1].toLowerCase() ?? null;
    const block = name ? BLOCK_TAGS.has(name) : /^<!doctype/i.test(tag);
    const breakable = afterTag && /^\s*$/.test(gap) && (gap === '' ? afterBlock && block : afterBlock || block);
    out += breakable ? '\n' : gap;
    out += tag;
    at = TAG.lastIndex;
    afterTag = true;
    afterBlock = block;
    if (name && RAW_TAGS.has(name) && !tag.startsWith('</') && !tag.endsWith('/>')) {
      const close = lower.indexOf(`</${name}`, at);
      const end = close < 0 ? html.length : close;
      out += html.slice(at, end);
      at = end;
      TAG.lastIndex = end;
      afterTag = false;
    }
  }
  return out + html.slice(at);
}

function run(command, args, env, logFile) {
  return new Promise((resolveRun) => {
    const log = createWriteStream(logFile);
    const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    child.on('close', (code) => log.end(() => resolveRun(code ?? 1)));
  });
}

function tail(file, lines = 30) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

async function fencedContext(browser, origin, options) {
  const context = await browser.newContext({ serviceWorkers: 'block', ...options });
  await context.route('**/*', (route) => {
    const target = new URL(route.request().url());
    if (target.origin === origin) return route.continue();
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  return context;
}

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (const animation of document.getAnimations()) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const inView = [...document.images].filter((img) => {
      if (img.complete) return false;
      const box = img.getBoundingClientRect();
      return box.bottom > 0 && box.top < window.innerHeight;
    });
    await Promise.race([
      Promise.all(inView.map((img) => img.decode().catch(() => {}))),
      new Promise((r) => setTimeout(r, 3_000)),
    ]);
  });
}

async function aimPage(page, url, find, width) {
  if (find !== null) {
    let pattern = findPattern(find);
    let markup = null;
    if ((await page.getByText(pattern).count()) === 0) {
      const stripped = stripMarkup(find);
      const second = stripped.trim() && stripped !== find ? findPattern(stripped) : null;
      if (!second || (await page.getByText(second).count()) === 0) {
        return {
          miss: 'the --find text is not on the page as written. If you wrote it, check for a joined word, a part that did not render, or markup the aim still holds.',
        };
      }
      pattern = second;
      markup = stripped;
    }
    const visible = page.getByText(pattern).filter({ visible: true }).first();
    if ((await visible.count()) === 0) {
      return { markup, note: `--find text is on the page but not visible at ${width} px; picture of the top` };
    }
    await visible.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    return markup === null ? null : { markup };
  }
  if (url.hash) {
    const found = await page.evaluate((hash) => {
      const id = decodeURIComponent(hash.slice(1));
      const target = document.getElementById(id) ?? document.getElementsByName(id)[0];
      if (!target) return false;
      target.scrollIntoView({ block: 'start', behavior: 'instant' });
      return true;
    }, url.hash);
    return found ? null : { miss: `${url.hash} has no target on the page. Check the id it points at.` };
  }
  return null;
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {{ url: URL, find: string | null, width: number }} target
 */
export async function takePicture(page, { url, find, width }) {
  await settle(page);
  const aim = await aimPage(page, url, find, width);
  await settle(page);
  return { aim, picture: await page.screenshot({ animations: 'disabled' }) };
}

async function main() {
  const { label, baseline, aims, refusals } = parseArgs(process.argv.slice(2));
  if (aims.length === 0 && refusals.length === 0) {
    console.error(USAGE);
    return 1;
  }

  if (aims.length === 0) {
    for (const line of refusals) console.log(line);
    console.log('Nothing to look at: every path was refused.');
    return 1;
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  const folder = join(root, '.look', label ? `${stamp}-${label}` : stamp);
  mkdirSync(folder, { recursive: true });

  let failed = refusals.length > 0;
  for (const line of refusals) console.log(line);

  const finish = (code) => {
    for (const line of CANNOT_SHOW) console.log(line);
    console.log(folder);
    return code;
  };

  const env = { ...process.env };
  delete env.SHOW_DRAFTS;

  if (!process.env.npm_execpath) {
    console.log('Run this through npm: npm run look -- <path>.');
    return finish(1);
  }

  let serveRoot = join(root, 'dist', 'client');
  let serveCwd = root;
  let baselineLease = () => {};
  const registries = [checkoutRegistry(root)].filter((registry) => registry !== null);
  if (baseline) {
    const { ensureBaseline } = await import('./baseline.mjs');
    const { baselinePaths, releaseLease } = await import('./lib/baseline.mjs');
    let built;
    try {
      built = await ensureBaseline();
    } catch (error) {
      console.log(error instanceof Error ? error.message : String(error));
      return finish(1);
    }
    baselineLease = () => releaseLease(built.lease);
    serveRoot = join(built.folder, 'dist', 'client');
    serveCwd = built.folder;
    registries.push(baselinePaths(built.dir).servers);
  } else {
    console.log(`Building the site without drafts${label ? ` (look labelled "${label}")` : ''}...`);
    const buildLog = join(folder, 'build.log');
    if ((await run(process.execPath, [process.env.npm_execpath, 'run', 'build'], env, buildLog)) !== 0) {
      console.log(`The build failed. Its last lines (all of it in ${buildLog}):\n${tail(buildLog)}`);
      return finish(1);
    }
  }

  const serverLog = join(folder, 'server.log');
  const logFd = openSync(serverLog, 'a');
  let started;
  try {
    started = await startServer({
      root: serveRoot,
      cwd: serveCwd,
      fixtures: true,
      registries,
      env,
      stdio: ['ignore', logFd, logFd],
    });
  } catch {
    console.log(`The server did not start. See ${serverLog}.`);
    return finish(1);
  } finally {
    closeSync(logFd);
    baselineLease();
  }
  const { child: server, origin } = started;
  const stopServer = () => {
    if (server.exitCode === null) server.kill();
  };
  process.once('exit', stopServer);
  process.once('SIGINT', () => {
    stopServer();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    stopServer();
    process.exit(143);
  });

  let browser;
  try {
    const { chromium } = await import('@playwright/test');
    browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
    const used = new Set();

    for (const { path, find } of aims) {
      let slug = slugFor(path);
      for (let n = 2; used.has(slug); n++) slug = `${slugFor(path)}-${n}`;
      used.add(slug);
      const url = new URL(path, origin);
      const heading = find === null ? path : `${path} --find ${JSON.stringify(find)}`;

      const probe = await fencedContext(browser, origin, {});
      let response;
      try {
        const page = await probe.newPage();
        response = await page.goto(url.href, { waitUntil: 'networkidle' });
      } catch (error) {
        console.log(`${heading}: does not resolve (${error instanceof Error ? error.message.split('\n')[0] : error}).`);
        failed = true;
        await probe.close();
        continue;
      }
      const status = response?.status() ?? 0;
      if (status < 200 || status >= 400) {
        console.log(`${heading}: does not resolve (HTTP ${status || 'no response'}).`);
        failed = true;
        await probe.close();
        continue;
      }
      const type = (response?.headers()['content-type'] ?? '').split(';')[0].trim();
      if (type !== 'text/html') {
        writeFileSync(join(folder, `${slug}.txt`), await response.text());
        console.log(`${heading}: not an HTML page (${type || 'no content type'}): no pictures, no twin. Served text: ${slug}.txt`);
        await probe.close();
        continue;
      }
      await probe.close();

      const aimed = [];
      const notes = new Set();
      let miss = null;
      const missed = [];
      for (const size of WIDTHS) {
        const viewport = { width: size.width, height: size.height };

        const context = await fencedContext(browser, origin, { viewport });
        try {
          const page = await context.newPage();
          await page.goto(url.href, { waitUntil: 'networkidle' });
          const { aim, picture } = await takePicture(page, { url, find, width: size.width });
          if (aim?.miss) miss = aim.miss;
          if (aim?.markup) {
            notes.add(`the aim held markup; it matched with the markup removed, as ${JSON.stringify(aim.markup)}. Aim with the sentence as it reads on the page`);
          }
          if (aim?.note) notes.add(aim.note);
          if (aim?.miss || aim?.note) missed.push(size.width);
          const file = `${slug}-${size.width}.png`;
          writeFileSync(join(folder, file), picture);
          aimed.push(file);
          if (size.width === TEXT_WIDTH) {
            writeFileSync(join(folder, `${slug}.txt`), `${await page.locator('body').innerText()}\n`);
            writeFileSync(join(folder, `${slug}.html`), `${readableHtml(await page.content())}\n`);
          }
        } finally {
          await context.close();
        }
      }

      const aimedAt = find !== null ? 'at the --find text' : url.hash ? `at ${url.hash}` : 'at the top';
      const where =
        missed.length === 0 ? aimedAt
        : missed.length === WIDTHS.length ? 'at the top'
        : `${aimedAt}, except at ${missed.join(' and ')} px, at the top`;
      const parts = [
        `${aimed.join(', ')} (one screen each, ${where})`,
        `${slug}.txt and ${slug}.html (visible text and rendered HTML, at desktop width, ${TEXT_WIDTH} px)`,
      ];
      const twin = markdownSiblingFor(url.pathname);
      if (twin === null) {
        notes.add('no twin (the path has no markdown sibling)');
      } else {
        const twinResponse = await fetch(new URL(twin, origin));
        if (twinResponse.ok) {
          writeFileSync(join(folder, `${slug}.md`), await twinResponse.text());
          parts.push(`${slug}.md (twin)`);
        } else {
          notes.add(`no twin (${twin} answered HTTP ${twinResponse.status})`);
        }
      }
      console.log(`${heading}: ${parts.join('; ')}${notes.size ? `. Note: ${[...notes].join('; ')}` : ''}.`);
      if (miss) {
        console.log(`${heading}: FAILED, ${miss}`);
        failed = true;
      }
    }
  } finally {
    await browser?.close();
    stopServer();
  }

  return finish(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
