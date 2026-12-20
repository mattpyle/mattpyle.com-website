#!/usr/bin/env node

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BYPASS_HEADER = 'x-vercel-protection-bypass';
export const BYPASS_ENV = 'VERCEL_AUTOMATION_BYPASS_SECRET';
export const ORIGIN_ENV = { preview: 'REVIEW_PREVIEW_ORIGIN', base: 'REVIEW_BASE_ORIGIN' };
export const LOOK_DIR_ENV = 'REVIEW_LOOK_DIR';
export const PROJECT_PREVIEW_HOST = /^mattpyle-com-website-[a-z0-9]+-mattpyles-projects\.vercel\.app$/;

const WIDTHS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];
const FIND_MAX = 200;
const REDIRECTS_MAX = 10;

const USAGE = 'Usage: node review-look.mjs --side preview|base <path> [--find "<text>"] [<path> [--find "<text>"] ...], each path starting with /';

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
  /** @type {Array<{ path: string; find: string | null }>} */
  const aims = [];
  let side = null;
  let probe = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--probe') probe = true;
    else if (arg === '--side') {
      const value = argv[++i];
      if (value !== 'preview' && value !== 'base') refusals.push('--side must be preview or base');
      else side = value;
    } else if (arg === '--find') {
      const value = argv[++i];
      const last = aims.at(-1);
      if (typeof value !== 'string' || value.trim() === '' || value.length > FIND_MAX) refusals.push(`--find needs 1 to ${FIND_MAX} characters`);
      else if (!last || last.find !== null) refusals.push('--find needs a path before it, one per path');
      else last.find = value;
    } else if (arg.startsWith('--')) refusals.push(`${arg}: the options are --side and --find`);
    else if (!arg.startsWith('/') || arg.startsWith('//') || arg.includes('\\')) refusals.push(`${arg}: a path starts with one /`);
    else aims.push({ path: arg, find: null });
  }
  return { side, aims, probe, refusals };
}

/**
 * @param {string} path
 */
export function slugFor(path) {
  const slug = path.replace(/[#?].*$/, '').replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9]+/g, '-');
  return slug === '' ? 'home' : slug.slice(0, 80);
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

async function fencedContext(browser, origin, secret, options) {
  const allowed = new URL(origin).origin;
  const bypass = secret && sendsBypass(allowed) ? secret : null;
  const context = await browser.newContext({ serviceWorkers: 'block', ...options });
  await context.route('**/*', (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== allowed) return route.abort('blockedbyclient');
    if (!bypass) return route.continue();
    return route.continue({ headers: { ...request.headers(), [BYPASS_HEADER]: bypass } });
  });
  await context.routeWebSocket(/.*/, (ws) => ws.close());
  return context;
}

async function aim(page, find) {
  if (find === null) return 'at the top';
  const target = page.getByText(find, { exact: false }).first();
  if ((await target.count()) === 0) return 'at the top: the --find text is not on the page';
  await target.scrollIntoViewIfNeeded().catch(() => {});
  return 'at the --find text';
}

async function main() {
  const { side, aims, probe, refusals } = parseArgs(process.argv.slice(2));
  if (probe) {
    await import('playwright');
    console.log('review-look: playwright loads');
    return 0;
  }
  for (const line of refusals) console.log(line);
  if (side === null || aims.length === 0) {
    console.log(USAGE);
    return 1;
  }
  const origin = process.env[ORIGIN_ENV[side]];
  if (!origin) {
    console.log(`No ${side} origin was given to this review.`);
    return 1;
  }
  const secret = process.env[BYPASS_ENV];
  const root = process.env[LOOK_DIR_ENV] ?? join(process.cwd(), '.review-look');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const folder = join(root, `${stamp}-${side}`);
  mkdirSync(folder, { recursive: true });
  const fetchHere = originFetch(origin, secret);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  let failed = refusals.length > 0;
  try {
    const used = new Set();
    for (const { path, find } of aims) {
      let slug = slugFor(path);
      for (let n = 2; used.has(slug); n++) slug = `${slugFor(path)}-${n}`;
      used.add(slug);
      const url = new URL(path, origin);
      if (url.origin !== new URL(origin).origin) {
        console.log(`${path}: refused, it leaves ${origin}.`);
        failed = true;
        continue;
      }
      const files = [];
      const notes = new Set();
      for (const size of WIDTHS) {
        const context = await fencedContext(browser, origin, secret, { viewport: size });
        try {
          const page = await context.newPage();
          const response = await page.goto(url.href, { waitUntil: 'networkidle', timeout: 60_000 });
          const status = response?.status() ?? 0;
          if (status < 200 || status >= 400) {
            notes.add(`HTTP ${status || 'no response'} at ${size.width} px`);
            continue;
          }
          await page.evaluate(() => document.fonts.ready);
          notes.add(`${size.width} px ${await aim(page, find)}`);
          const picture = `${slug}-${size.width}.png`;
          writeFileSync(join(folder, picture), await page.screenshot());
          files.push(picture);
          if (size.width === 1280) {
            writeFileSync(join(folder, `${slug}.txt`), `${await page.locator('body').innerText()}\n`);
            files.push(`${slug}.txt`);
          }
        } catch (error) {
          notes.add(`failed at ${size.width} px: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
        } finally {
          await context.close();
        }
      }
      try {
        const twin = await fetchHere(url.href, { headers: { Accept: 'text/markdown' } });
        const type = (twin.headers.get('content-type') ?? '').split(';')[0].trim();
        if (twin.ok && type === 'text/markdown') {
          writeFileSync(join(folder, `${slug}.md`), await twin.text());
          files.push(`${slug}.md`);
        } else notes.add(`no twin (HTTP ${twin.status}, ${type || 'no content type'})`);
      } catch (error) {
        notes.add(`no twin (${error instanceof Error ? error.message : error})`);
      }
      if (files.length === 0) failed = true;
      console.log(`${side} ${path}: ${files.map((file) => join(folder, file)).join(', ') || 'no files'}. ${[...notes].join('; ')}.`);
    }
  } finally {
    await browser.close();
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
