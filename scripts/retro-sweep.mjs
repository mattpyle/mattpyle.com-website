#!/usr/bin/env node

import { chromium } from '@playwright/test';
import { RETRO_ROUTES, RETRO_ROUTE_STATUS } from './lib/retro-routes.mjs';

const args = process.argv.slice(2);
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index !== -1 && args[index + 1]) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}

const base = flag('base', 'http://localhost:4321').replace(/\/$/, '');

const VIEWPORT = { width: 1280, height: 900 };

const RETRO_FONTS = ['Georgia', 'Comic Sans MS', 'Verdana', 'Courier New'];

const COLOUR_PROPERTIES = [
  'color',
  'backgroundColor',
  'borderTopColor',
  'borderRightColor',
  'borderBottomColor',
  'borderLeftColor',
  'outlineColor',
  'textDecorationColor',
];
const MODERN_COLOUR = /oklch\(|color\(/;

/**
 * @type {{ id: string, route: string, matches: (finding: { selector: string, property: string, value: string }) => boolean, why: string }[]}
 */
const ALLOWLIST = [];

function allowanceFor(route, finding) {
  return ALLOWLIST.find((entry) => entry.route === route && entry.matches(finding));
}

const PREPARE = {
  '/webmcp': async (page) => {
    const run = page.locator('.tool-card .run-button:not([disabled])').first();
    await run.waitFor({ state: 'visible', timeout: 15_000 });
    await run.click();
    await page
      .locator('.tool-card [data-frame][data-state="success"]')
      .first()
      .waitFor({ timeout: 15_000 });
  },
};

async function openRetro(context, path) {
  const page = await context.newPage();
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
    } catch {
    }
  });
  const response = await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
  const expected = RETRO_ROUTE_STATUS[path] ?? 200;
  if (!response || response.status() !== expected) {
    throw new Error(`${path}: expected ${expected} from ${base}, got ${response?.status() ?? 'no response'}. Is the build served?`);
  }
  const appearance = await page.locator('html').getAttribute('data-appearance');
  if (appearance !== 'retro') {
    throw new Error(`${path}: data-appearance is "${appearance}", not "retro".`);
  }
  return page;
}

async function sweep(page) {
  return await page.evaluate(
    ({ properties, modern, fonts }) => {
      const modernColour = new RegExp(modern);

      function describe(el) {
        const parts = [];
        for (let node = el; node && node !== document.body; node = node.parentElement) {
          let part = node.tagName.toLowerCase();
          if (node.id) part += `#${node.id}`;
          else if (node.classList.length) part += `.${[...node.classList].join('.')}`;
          parts.unshift(part);
          if (node.id) break;
        }
        return parts.join(' > ');
      }

      const findings = [];
      const elements = [...document.querySelectorAll('main *')];
      let visible = 0;

      for (const el of elements) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const box = el.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue;
        visible++;

        const selector = describe(el);
        for (const property of properties) {
          const value = style[property];
          if (value && modernColour.test(value)) findings.push({ selector, property, value });
        }

        const family = style.fontFamily;
        if (!fonts.some((face) => family.includes(face))) {
          findings.push({ selector, property: 'fontFamily', value: family });
        }
      }

      return { findings, visible, total: elements.length };
    },
    { properties: COLOUR_PROPERTIES, modern: MODERN_COLOUR.source, fonts: RETRO_FONTS },
  );
}

const only = flag('routes', '')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);
const unknown = only.filter((path) => !RETRO_ROUTES.includes(path));
if (unknown.length > 0) {
  console.error(`retro-sweep: no such route(s): ${unknown.join(', ')}`);
  process.exit(2);
}
const routes = only.length > 0 ? only : RETRO_ROUTES;

console.log(`retro-sweep: ${routes.length} route(s) from ${base} in retro at ${VIEWPORT.width}px`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: VIEWPORT });
let failures = 0;
let allowed = 0;

try {
  for (const route of routes) {
    const page = await openRetro(context, route);
    try {
      await PREPARE[route]?.(page);
      const { findings, visible, total } = await sweep(page);

      const reported = [];
      for (const finding of findings) {
        const allowance = allowanceFor(route, finding);
        if (allowance) {
          allowed++;
          continue;
        }
        reported.push(finding);
      }
      failures += reported.length;

      console.log(`\n${route}: ${reported.length} finding(s) over ${visible} visible element(s) (${total} total)`);
      for (const { selector, property, value } of reported) {
        console.log(`  ${property}: ${value}\n    ${selector}`);
      }
    } finally {
      await page.close();
    }
  }
} finally {
  await context.close();
  await browser.close();
}

if (allowed > 0) console.log(`\n${allowed} finding(s) covered by an allowlist entry.`);

if (failures > 0) {
  console.error(`\nretro-sweep: FAILED — ${failures} finding(s) across ${routes.length} route(s).`);
  process.exit(1);
}

console.log(`\nretro-sweep: ${routes.length} route(s) clean, 0 findings, ${ALLOWLIST.length} allowlist entr(ies).`);
