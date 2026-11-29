#!/usr/bin/env node
/**
 * Compare computed styles of every element across two served builds of the site.
 *
 * WHY THIS EXISTS. Moving base element rules into `@layer base` or extracting shared components
 * into `@layer components` changes cascade precedence silently: a layered rule loses to every
 * unlayered rule regardless of specificity, and a broken link colour or dropped transition can
 * hide in a screenshot. This script compares the exact computed values of every property set by
 * the site's base rules across every route, appearance, and viewport width, in resting state,
 * `::before`/`::after`, `::selection`, `:focus-visible`, and `a:hover`.
 *
 * It builds nothing itself and takes any two HTTP(S) origins (local `serve-built-site.mjs`
 * servers or remote deployments).
 *
 * Usage:
 *   node scripts/compare-computed-styles.mjs --before http://127.0.0.1:4321 --after http://127.0.0.1:4322
 *   npm run compare:styles -- --before http://127.0.0.1:4321 --after http://127.0.0.1:4322 [--properties all|base] [--routes /,/writing]
 *
 * Modes (`--properties`):
 *   - `all` (default): every computed CSS longhand exposed by Chromium on every element and on every
 *     painted `::before` and `::after` pseudo-element, plus `::selection`, `:focus-visible`, and
 *     `a:hover`. Use for component extractions and shared-style refactors.
 *   - `base`: only the 34 longhands set by `global.css`'s base rules plus `::before`/`::after`
 *     `box-sizing`, `::selection`, `:focus-visible`, and `a:hover`. Faster (~73s vs ~133s across
 *     all 18 routes) when a change touches only `@layer base` element defaults.
 *
 * Exit 0 on zero differences, 1 on any style or DOM mismatch, 2 on usage or origin error.
 */

import { chromium } from '@playwright/test';
import { RETRO_ROUTES, RETRO_ROUTE_STATUS } from './lib/retro-routes.mjs';

const args = process.argv.slice(2);
function flag(name, fallback = '') {
  const index = args.indexOf(`--${name}`);
  if (index !== -1 && args[index + 1] && !args[index + 1].startsWith('--')) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}

const beforeOrigin = flag('before').replace(/\/$/, '');
const afterOrigin = flag('after').replace(/\/$/, '');

if (!beforeOrigin || !afterOrigin) {
  console.error(
    'compare-computed-styles: both --before <url> and --after <url> are required.\n' +
      'Example: npm run compare:styles -- --before http://127.0.0.1:4321 --after http://127.0.0.1:4322',
  );
  process.exit(2);
}

const onlyRoutes = flag('routes')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);
const unknownRoutes = onlyRoutes.filter((path) => !RETRO_ROUTES.includes(path));
if (unknownRoutes.length > 0) {
  console.error(`compare-computed-styles: unknown route(s): ${unknownRoutes.join(', ')}`);
  process.exit(2);
}
const routes = onlyRoutes.length > 0 ? onlyRoutes : RETRO_ROUTES;

const widths = flag('widths', '390,1280')
  .split(',')
  .map((w) => Number(w.trim()))
  .filter((w) => Number.isFinite(w) && w > 0);
if (widths.length === 0) {
  console.error('compare-computed-styles: --widths must list one or more positive integers.');
  process.exit(2);
}

const appearances = flag('appearances', 'modern,retro')
  .split(',')
  .map((a) => a.trim())
  .filter(Boolean);
const invalidAppearances = appearances.filter((a) => a !== 'modern' && a !== 'retro');
if (invalidAppearances.length > 0 || appearances.length === 0) {
  console.error('compare-computed-styles: --appearances accepts modern, retro, or both.');
  process.exit(2);
}

const propertiesMode = flag('properties', 'all');
if (propertiesMode !== 'base' && propertiesMode !== 'all') {
  console.error('compare-computed-styles: --properties accepts "base" or "all".');
  process.exit(2);
}

const VIEWPORT_HEIGHT = 900;

/**
 * Every longhand CSS property set by the element-level base defaults in `src/styles/global.css`
 * (`*`, `html`, `body`, `a`, `::selection`, `*:focus-visible`, both legacy and `body.skin-redesign`).
 */
const RESTING_PROPERTIES = [
  'box-sizing',
  '-webkit-text-size-adjust',
  'scroll-padding-top',
  'scrollbar-gutter',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'background-color',
  'background-image',
  'background-position',
  'background-repeat',
  'background-size',
  'background-clip',
  'background-origin',
  'background-attachment',
  'color',
  'font-family',
  '-webkit-font-smoothing',
  'display',
  'flex-direction',
  'min-height',
  'text-decoration-line',
  'text-decoration-style',
  'text-decoration-color',
  'text-decoration-thickness',
  'transition-property',
  'transition-duration',
  'transition-timing-function',
  'transition-delay',
  'outline-style',
  'outline-width',
  'outline-color',
  'outline-offset',
];

const SELECTION_PROPERTIES = ['background-color', 'color', 'text-shadow'];
const FOCUS_VISIBLE_PROPERTIES = ['outline-style', 'outline-width', 'outline-color', 'outline-offset'];
const HOVER_PROPERTIES = ['color'];

const FOCUS_VISIBLE_SELECTOR = 'a, button, input, select, summary, textarea, [tabindex]';
const HOVER_SELECTOR = 'a';

/** Mirrors `scripts/retro-sweep.mjs`: run the first `/webmcp` tool so JSON spans exist in DOM. */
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

function normaliseValue(value, origin) {
  if (!value) return value;
  return origin ? value.replaceAll(origin, '<origin>') : value;
}

/** Open a route on an origin in the chosen appearance and viewport width. */
async function openPage(context, origin, route, appearance) {
  const page = await context.newPage();
  await page.addInitScript((mode) => {
    try {
      if (mode === 'retro') localStorage.setItem('mattpyle:appearance', 'retro');
      else localStorage.removeItem('mattpyle:appearance');
    } catch {
      /* ignore */
    }
  }, appearance);

  const url = `${origin}${route}`;
  const response = await page.goto(url, { waitUntil: 'networkidle' });
  const expected = RETRO_ROUTE_STATUS[route] ?? 200;
  if (!response || response.status() !== expected) {
    throw new Error(`${route} (${appearance}): expected HTTP ${expected} from ${origin}, got ${response?.status() ?? 'no response'}.`);
  }

  const actualAppearance = await page.locator('html').getAttribute('data-appearance');
  if (appearance === 'retro' && actualAppearance !== 'retro') {
    throw new Error(`${route} (${appearance}): data-appearance is "${actualAppearance}", expected "retro" on ${origin}.`);
  }
  if (appearance === 'modern' && actualAppearance === 'retro') {
    throw new Error(`${route} (${appearance}): data-appearance is "retro", expected modern on ${origin}.`);
  }

  await PREPARE[route]?.(page);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

/**
 * Pass 1: Resting computed styles for every element from `html` and `body` down, plus
 * `::before`/`::after` (either `box-sizing` in `base` mode or every computed longhand in `all`
 * mode) and `::selection` styles.
 *
 * Active CSS animations are settled deterministically before reading so animated properties
 * (`transform` on `riseIn`/`barGrow`/`retro-marquee`, `filter` on `retro-hue`) do not race
 * between builds: finite animations jump to their finished state and infinite animations pause
 * at `currentTime = 0`, leaving `animation-duration` and `transition-duration` untouched.
 */
async function snapshotResting(page, origin, mode) {
  const { propNames, pseudoPropNames, entries } = await page.evaluate(
    ({ restingProps, selectionProps, mode }) => {
      const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);

      if (typeof document.getAnimations === 'function') {
        for (const anim of document.getAnimations()) {
          try {
            const iterations = anim.effect?.getComputedTiming?.().iterations;
            if (iterations === Infinity) {
              anim.pause();
              anim.currentTime = 0;
            } else {
              anim.finish();
            }
          } catch {
            /* ignore */
          }
        }
      }

      const rootStyle = getComputedStyle(document.documentElement);
      const allLonghands =
        mode === 'all' ? Array.from(rootStyle).filter((prop) => !prop.startsWith('--')) : null;
      const propNames = allLonghands ?? restingProps;
      const pseudoPropNames = allLonghands ?? ['box-sizing'];

      function describe(el) {
        if (el === document.documentElement) return 'html';
        const parts = [];
        for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
          let part = node.tagName.toLowerCase();
          if (node.id) {
            part += `#${node.id}`;
            parts.unshift(part);
            break;
          }
          if (node.classList.length) {
            part += `.${[...node.classList].join('.')}`;
          }
          if (node.parentElement) {
            const sameTag = [...node.parentElement.children].filter((child) => child.tagName === node.tagName);
            if (sameTag.length > 1) {
              part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
            }
          }
          parts.unshift(part);
        }
        return parts.join(' > ');
      }

      const elements = [
        document.documentElement,
        document.body,
        ...document.body.querySelectorAll('*'),
      ].filter((el) => el && !SKIP_TAGS.has(el.tagName));

      const entries = [];
      for (const el of elements) {
        const selector = describe(el);
        const computed = getComputedStyle(el);
        const values = new Array(propNames.length);
        for (let i = 0; i < propNames.length; i++) {
          values[i] = computed.getPropertyValue(propNames[i]);
        }

        const pseudos = [];
        for (const pseudo of ['::before', '::after']) {
          const pseudoStyle = getComputedStyle(el, pseudo);
          if (pseudoStyle.content && pseudoStyle.content !== 'none') {
            const pseudoValues = new Array(pseudoPropNames.length);
            for (let i = 0; i < pseudoPropNames.length; i++) {
              pseudoValues[i] = pseudoStyle.getPropertyValue(pseudoPropNames[i]);
            }
            pseudos.push([pseudo, pseudoValues]);
          }
        }

        const selectionStyle = getComputedStyle(el, '::selection');
        const selectionValues = new Array(selectionProps.length);
        for (let i = 0; i < selectionProps.length; i++) {
          selectionValues[i] = selectionStyle.getPropertyValue(selectionProps[i]);
        }

        entries.push([selector, values, pseudos, selectionValues]);
      }

      return { propNames, pseudoPropNames, entries };
    },
    { restingProps: RESTING_PROPERTIES, selectionProps: SELECTION_PROPERTIES, mode },
  );

  const map = new Map();
  for (const [selector, values, pseudos, selectionValues] of entries) {
    const styles = {};
    for (let i = 0; i < propNames.length; i++) {
      styles[propNames[i]] = normaliseValue(values[i], origin);
    }
    for (const [pseudo, pseudoValues] of pseudos) {
      for (let i = 0; i < pseudoPropNames.length; i++) {
        styles[`${pseudo} ${pseudoPropNames[i]}`] = normaliseValue(pseudoValues[i], origin);
      }
    }
    for (let i = 0; i < SELECTION_PROPERTIES.length; i++) {
      styles[`::selection ${SELECTION_PROPERTIES[i]}`] = normaliseValue(selectionValues[i], origin);
    }
    map.set(selector, styles);
  }
  return { map, propertyCount: propNames.length };
}

/**
 * Pass 2: Force `:focus-visible` on every element matching the moved focus selector and `:hover`
 * on every `<a>`, with no visibility filter (closed `<details>` children included).
 *
 * Uses `reducedMotion: 'reduce'` (only after Pass 1 has recorded resting `transition-*`) plus
 * `el.getAnimations().forEach((a) => a.finish())` so transitions settle synchronously with zero
 * CSP-blocked injected stylesheets.
 */
async function snapshotForcedPseudoStates(context, page, origin) {
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');

  const results = new Map();
  const skipped = [];

  const readNodeScript = `function(props) {
    function describe(el) {
      if (el === document.documentElement) return 'html';
      const parts = [];
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
        let part = node.tagName.toLowerCase();
        if (node.id) {
          part += '#' + node.id;
          parts.unshift(part);
          break;
        }
        if (node.classList.length) {
          part += '.' + [...node.classList].join('.');
        }
        if (node.parentElement) {
          const sameTag = [...node.parentElement.children].filter((child) => child.tagName === node.tagName);
          if (sameTag.length > 1) {
            part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
          }
        }
        parts.unshift(part);
      }
      return parts.join(' > ');
    }
    if (typeof this.getAnimations === 'function') {
      for (const anim of this.getAnimations()) {
        try { anim.finish(); } catch {}
      }
    }
    const style = getComputedStyle(this);
    const values = {};
    for (const prop of props) {
      values[prop] = style.getPropertyValue(prop);
    }
    return { selector: describe(this), values };
  }`;

  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });

    const states = [
      {
        label: ':focus-visible',
        selector: FOCUS_VISIBLE_SELECTOR,
        pseudoClasses: ['focus', 'focus-visible'],
        properties: FOCUS_VISIBLE_PROPERTIES,
      },
      {
        label: ':hover',
        selector: HOVER_SELECTOR,
        pseudoClasses: ['hover'],
        properties: HOVER_PROPERTIES,
      },
    ];

    for (const state of states) {
      const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
        nodeId: root.nodeId,
        selector: state.selector,
      });

      for (const nodeId of nodeIds) {
        try {
          await cdp.send('CSS.forcePseudoState', {
            nodeId,
            forcedPseudoClasses: state.pseudoClasses,
          });
          const { object } = await cdp.send('DOM.resolveNode', { nodeId });
          if (!object?.objectId) {
            skipped.push({ state: state.label, reason: 'DOM.resolveNode returned no objectId' });
            continue;
          }
          const evalResult = await cdp.send('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration: readNodeScript,
            arguments: [{ value: state.properties }],
            returnByValue: true,
          });
          await cdp.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});

          if (evalResult.exceptionDetails || !evalResult.result?.value) {
            skipped.push({
              state: state.label,
              reason: evalResult.exceptionDetails?.text ?? 'empty evaluation result',
            });
            continue;
          }

          const { selector, values } = evalResult.result.value;
          const entry = results.get(selector) ?? {};
          for (const [prop, val] of Object.entries(values)) {
            entry[`${state.label} ${prop}`] = normaliseValue(val, origin);
          }
          results.set(selector, entry);
        } catch (error) {
          skipped.push({ state: state.label, reason: error instanceof Error ? error.message : String(error) });
        } finally {
          await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }).catch(() => {});
        }
      }
    }
  } finally {
    await cdp.detach().catch(() => {});
  }

  return { map: results, skipped };
}

function mergeMaps(resting, forced) {
  const merged = new Map();
  for (const [selector, styles] of resting.entries()) {
    merged.set(selector, { ...styles });
  }
  for (const [selector, styles] of forced.entries()) {
    const existing = merged.get(selector) ?? {};
    merged.set(selector, { ...existing, ...styles });
  }
  return merged;
}

function diffSnapshots(beforeMap, afterMap, contextInfo) {
  const diffs = [];
  const allSelectors = new Set([...beforeMap.keys(), ...afterMap.keys()]);

  for (const selector of allSelectors) {
    const beforeStyles = beforeMap.get(selector);
    const afterStyles = afterMap.get(selector);

    if (!beforeStyles) {
      diffs.push({
        ...contextInfo,
        selector,
        property: '<element>',
        before: '<missing>',
        after: '<present>',
      });
      continue;
    }
    if (!afterStyles) {
      diffs.push({
        ...contextInfo,
        selector,
        property: '<element>',
        before: '<present>',
        after: '<missing>',
      });
      continue;
    }

    const allProps = new Set([...Object.keys(beforeStyles), ...Object.keys(afterStyles)]);
    for (const property of allProps) {
      const beforeVal = beforeStyles[property] ?? '<unset>';
      const afterVal = afterStyles[property] ?? '<unset>';
      if (beforeVal !== afterVal) {
        diffs.push({
          ...contextInfo,
          selector,
          property,
          before: beforeVal,
          after: afterVal,
        });
      }
    }
  }

  return diffs;
}

const startedAt = Date.now();
console.log(
  `compare-computed-styles: ${routes.length} route(s), ${appearances.join(' + ')}, widths ${widths.join('px, ')}px, properties ${propertiesMode}`,
);
console.log(`  before: ${beforeOrigin}`);
console.log(`  after:  ${afterOrigin}`);

const browser = await chromium.launch();
const allDiffs = [];
const allSkipped = [];
let totalComparisons = 0;
let measuredPropertyCount = 0;

try {
  for (const width of widths) {
    const beforeContext = await browser.newContext({ viewport: { width, height: VIEWPORT_HEIGHT } });
    const afterContext = await browser.newContext({ viewport: { width, height: VIEWPORT_HEIGHT } });

    try {
      for (const appearance of appearances) {
        for (const route of routes) {
          const [beforePage, afterPage] = await Promise.all([
            openPage(beforeContext, beforeOrigin, route, appearance),
            openPage(afterContext, afterOrigin, route, appearance),
          ]);

          try {
            const [beforeResting, afterResting] = await Promise.all([
              snapshotResting(beforePage, beforeOrigin, propertiesMode),
              snapshotResting(afterPage, afterOrigin, propertiesMode),
            ]);
            measuredPropertyCount = Math.max(
              measuredPropertyCount,
              beforeResting.propertyCount,
              afterResting.propertyCount,
            );

            const [beforeForced, afterForced] = await Promise.all([
              snapshotForcedPseudoStates(beforeContext, beforePage, beforeOrigin),
              snapshotForcedPseudoStates(afterContext, afterPage, afterOrigin),
            ]);

            for (const skip of beforeForced.skipped) {
              allSkipped.push({ origin: 'before', route, appearance, width, ...skip });
            }
            for (const skip of afterForced.skipped) {
              allSkipped.push({ origin: 'after', route, appearance, width, ...skip });
            }

            const beforeMerged = mergeMaps(beforeResting.map, beforeForced.map);
            const afterMerged = mergeMaps(afterResting.map, afterForced.map);
            totalComparisons += Math.max(beforeMerged.size, afterMerged.size);

            const diffs = diffSnapshots(beforeMerged, afterMerged, { route, appearance, width });
            allDiffs.push(...diffs);
          } finally {
            await Promise.all([beforePage.close(), afterPage.close()]);
          }
        }
      }
    } finally {
      await Promise.all([beforeContext.close(), afterContext.close()]);
    }
  }
} catch (error) {
  console.error(`compare-computed-styles: ERROR — ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
} finally {
  await browser.close();
}

const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

if (allSkipped.length > 0) {
  const byReason = new Map();
  for (const item of allSkipped) {
    const key = `${item.state}: ${item.reason}`;
    byReason.set(key, (byReason.get(key) ?? 0) + 1);
  }
  console.log(`\nPass 2 skipped ${allSkipped.length} element(s):`);
  for (const [reason, count] of byReason.entries()) {
    console.log(`  ${count}x ${reason}`);
  }
}

if (allDiffs.length > 0) {
  console.log(`\nFound ${allDiffs.length} difference(s):`);
  for (const diff of allDiffs) {
    console.log(
      `  [${diff.appearance} ${diff.width}px] ${diff.route} | ${diff.selector} | ${diff.property}: ${diff.before} -> ${diff.after}`,
    );
  }
  console.error(
    `\ncompare-computed-styles: FAILED — ${allDiffs.length} difference(s) across ${totalComparisons} element snapshot(s) (${measuredPropertyCount} longhands, ${elapsedSec}s).`,
  );
  process.exit(1);
}

console.log(
  `\ncompare-computed-styles: CLEAN — 0 differences across ${routes.length} route(s), ${appearances.length} appearance(s), ${widths.length} width(s) (${totalComparisons} element snapshots, ${measuredPropertyCount} longhands, ${allSkipped.length} Pass 2 skips, ${elapsedSec}s).`,
);
