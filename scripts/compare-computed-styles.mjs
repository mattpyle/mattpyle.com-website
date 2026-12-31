#!/usr/bin/env node

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { checkoutRegistry, startServer } from './lib/preview-servers.mjs';
import { RETRO_ROUTE_STATUS, selectRoutes } from './lib/retro-routes.mjs';
import {
  buildGroupedSummary,
  buildSummaryLines,
  diffTrees,
  formatDiffLine,
  formatGroupedLine,
  SELECTION_PROPERTIES,
} from './lib/style-diff.mjs';

const args = process.argv.slice(2);
function flag(name, fallback = '') {
  const index = args.indexOf(`--${name}`);
  if (index !== -1 && args[index + 1] && !args[index + 1].startsWith('--')) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}
function hasFlag(name) {
  return args.includes(`--${name}`);
}

const BASELINE = 'baseline';
const beforeFlag = flag('before').replace(/\/$/, '');
const afterFlag = flag('after').replace(/\/$/, '');
const afterGiven = args.some((arg) => arg === '--after' || arg.startsWith('--after='));

if (!beforeFlag || (afterGiven && !afterFlag)) {
  console.error(
    'Usage: npm run compare:styles -- --before <url|baseline> [--after <url>] [--routes <name,name>]\n' +
      "Without --after, it serves this checkout's last build and stops that server at the end.\n" +
      'Example: npm run compare:styles -- --before baseline --routes activity,steward',
  );
  process.exit(2);
}

const root = fileURLToPath(new URL('..', import.meta.url));
const ownBuild = join(root, 'dist', 'client');
if (!afterFlag && !existsSync(ownBuild)) {
  console.error(`compare-computed-styles: no build at ${ownBuild}. Run \`npm run build\` first, or pass --after <url>.`);
  process.exit(2);
}

const { routes, unknown: unknownRoutes } = selectRoutes(flag('routes'));
if (unknownRoutes.length > 0) {
  console.error(
    `compare-computed-styles: unknown route(s): ${unknownRoutes.join(', ')}\n` +
      'Name routes from scripts/lib/retro-routes.mjs without the leading slash, as in --routes activity,steward. Git Bash on Windows rewrites /activity.',
  );
  process.exit(2);
}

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

const customHoverSelector = flag('hover-selector');
const showGeometry = hasFlag('geometry');
const showFull = hasFlag('full');

const VIEWPORT_HEIGHT = 900;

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

const FOCUS_VISIBLE_PROPERTIES = ['outline-style', 'outline-width', 'outline-color', 'outline-offset'];
const HOVER_PROPERTIES = ['color'];

const FOCUS_VISIBLE_SELECTOR = 'a, button, input, select, summary, textarea, [tabindex]';
const HOVER_SELECTOR_BASE = 'a';
const HOVER_SELECTOR_ALL = 'a, h2, div:has(> h2), div:has(> h2) > *';

async function runFirstTool(page, outcome) {
  const run = page.locator('.tool-card .run-button:not([disabled])').first();
  await run.waitFor({ state: 'visible', timeout: 15_000 });
  await run.click();
  await page.locator(`.tool-card [data-frame][data-state="${outcome}"]`).first().waitFor({ timeout: 15_000 });
}

const WEBMCP_INDEX = '**/webmcp/index.json';

const ROUTE_STATES = {
  '/webmcp': [
    { label: 'tool not run' },
    { label: 'tool returned', prepare: (page) => runFirstTool(page, 'success') },
    {
      label: 'tool running',
      prepare: async (page) => {
        await page.route(WEBMCP_INDEX, () => {});
        await runFirstTool(page, 'running');
      },
    },
    {
      label: 'tool failed',
      prepare: async (page) => {
        await page.route(WEBMCP_INDEX, (request) => request.abort());
        await runFirstTool(page, 'error');
      },
    },
  ],
};

const views = routes.flatMap((route) =>
  (ROUTE_STATES[route] ?? [{}]).map(({ label, prepare }) => ({
    route,
    prepare,
    name: label ? `${route} (${label})` : route,
  })),
);

function normaliseValue(value, origin) {
  if (!value) return value;
  return origin ? value.replaceAll(origin, '<origin>') : value;
}

async function openPage(context, origin, { route, prepare }, appearance) {
  const page = await context.newPage();
  await page.addInitScript((mode) => {
    try {
      if (mode === 'retro') localStorage.setItem('mattpyle:appearance', 'retro');
      else localStorage.removeItem('mattpyle:appearance');
    } catch {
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

  await prepare?.(page);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function snapshotResting(page, origin, mode) {
  const { propNames, pseudoPropNames, tree } = await page.evaluate(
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
          }
        }
      }

      const rootStyle = getComputedStyle(document.documentElement);
      const allLonghands =
        mode === 'all' ? Array.from(rootStyle).filter((prop) => !prop.startsWith('--')) : null;
      const propNames = allLonghands ?? restingProps;
      const pseudoPropNames = allLonghands ?? ['box-sizing'];

      function alignmentHint(el) {
        const mod = el.getAttribute('data-module');
        if (mod) return `mod:${mod}`;
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) return `lbl:${labelledBy}`;
        for (const child of el.children) {
          if (/^H[1-4]$/.test(child.tagName)) {
            return `h:${child.id || child.textContent.trim().slice(0, 40)}`;
          }
        }
        return '';
      }

      function captureNode(el, domPath) {
        const computed = getComputedStyle(el);
        const resting = new Array(propNames.length);
        for (let i = 0; i < propNames.length; i++) {
          resting[i] = computed.getPropertyValue(propNames[i]);
        }

        const pseudos = { '::before': null, '::after': null };
        for (const pseudo of ['::before', '::after']) {
          const pseudoStyle = getComputedStyle(el, pseudo);
          if (pseudoStyle.content && pseudoStyle.content !== 'none') {
            const pseudoValues = new Array(pseudoPropNames.length);
            for (let i = 0; i < pseudoPropNames.length; i++) {
              pseudoValues[i] = pseudoStyle.getPropertyValue(pseudoPropNames[i]);
            }
            pseudos[pseudo] = { content: pseudoStyle.content, values: pseudoValues };
          }
        }

        const selectionStyle = getComputedStyle(el, '::selection');
        const selection = new Array(selectionProps.length);
        for (let i = 0; i < selectionProps.length; i++) {
          selection[i] = selectionStyle.getPropertyValue(selectionProps[i]);
        }

        const children = [];
        if (el === document.documentElement) {
          if (document.body) {
            children.push(captureNode(document.body, 'body'));
          }
        } else {
          let idx = 0;
          for (const child of el.children) {
            if (SKIP_TAGS.has(child.tagName)) continue;
            children.push(captureNode(child, `${domPath}/${idx}`));
            idx++;
          }
        }

        return {
          domPath,
          tag: el.tagName.toLowerCase(),
          id: el.id || '',
          classes: [...el.classList],
          hint: alignmentHint(el),
          resting,
          pseudos,
          selection,
          children,
        };
      }

      return {
        propNames,
        pseudoPropNames,
        tree: captureNode(document.documentElement, 'html'),
      };
    },
    { restingProps: RESTING_PROPERTIES, selectionProps: SELECTION_PROPERTIES, mode },
  );

  const byDomPath = new Map();
  let nodeCount = 0;

  function normaliseTree(node) {
    nodeCount++;
    for (let i = 0; i < node.resting.length; i++) {
      node.resting[i] = normaliseValue(node.resting[i], origin);
    }
    for (const pseudo of ['::before', '::after']) {
      const entry = node.pseudos[pseudo];
      if (entry) {
        entry.content = normaliseValue(entry.content, origin);
        for (let i = 0; i < entry.values.length; i++) {
          entry.values[i] = normaliseValue(entry.values[i], origin);
        }
      }
    }
    for (let i = 0; i < node.selection.length; i++) {
      node.selection[i] = normaliseValue(node.selection[i], origin);
    }
    node.forced = {};
    byDomPath.set(node.domPath, node);
    for (const child of node.children) {
      normaliseTree(child);
    }
  }

  normaliseTree(tree);
  return { tree, byDomPath, propNames, pseudoPropNames, nodeCount, propertyCount: propNames.length };
}

async function snapshotForcedPseudoStates(context, page, origin, mode, restingSnapshot) {
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');

  const skipped = [];

  const readNodeScript = `function(props) {
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);
    function computeDomPath(el) {
      if (el === document.documentElement) return 'html';
      if (el === document.body) return 'body';
      const indices = [];
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        const parent = node.parentElement;
        if (!parent) return '';
        let idx = 0;
        for (const sibling of parent.children) {
          if (SKIP_TAGS.has(sibling.tagName)) continue;
          if (sibling === node) break;
          idx++;
        }
        indices.unshift(idx);
      }
      return 'body/' + indices.join('/');
    }
    if (typeof this.getAnimations === 'function') {
      for (const anim of this.getAnimations()) {
        try { anim.finish(); } catch {}
      }
    }
    const style = getComputedStyle(this);
    const values = new Array(props.length);
    for (let i = 0; i < props.length; i++) {
      values[i] = style.getPropertyValue(props[i]);
    }
    return { domPath: computeDomPath(this), values };
  }`;

  const hoverSelector = customHoverSelector || (mode === 'all' ? HOVER_SELECTOR_ALL : HOVER_SELECTOR_BASE);
  const states = [
    {
      label: ':focus-visible',
      selector: FOCUS_VISIBLE_SELECTOR,
      pseudoClasses: ['focus', 'focus-visible'],
      properties: mode === 'all' ? restingSnapshot.propNames : FOCUS_VISIBLE_PROPERTIES,
    },
    {
      label: ':hover',
      selector: hoverSelector,
      pseudoClasses: ['hover'],
      properties: mode === 'all' ? restingSnapshot.propNames : HOVER_PROPERTIES,
    },
  ];

  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });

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

          const { domPath, values } = evalResult.result.value;
          const node = restingSnapshot.byDomPath.get(domPath);
          if (!node) continue;
          const normalised = new Array(values.length);
          for (let i = 0; i < values.length; i++) {
            normalised[i] = normaliseValue(values[i], origin);
          }
          node.forced[state.label] = { props: state.properties, values: normalised };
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

  return { skipped };
}

async function serveBefore() {
  const { ensureBaseline, serveBaseline } = await import('./baseline.mjs');
  const { dir, folder, lease } = await ensureBaseline();
  const { origin } = await serveBaseline({ dir, folder, lease, detached: false });
  return origin;
}

async function serveOwnBuild() {
  const registry = checkoutRegistry(root);
  const { child, origin } = await startServer({
    root: ownBuild,
    cwd: root,
    fixtures: true,
    registries: registry ? [registry] : [],
  });
  process.once('exit', () => child.kill());
  return origin;
}

process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

let beforeOrigin;
let afterOrigin;
try {
  beforeOrigin = beforeFlag === BASELINE ? await serveBefore() : beforeFlag;
  afterOrigin = afterFlag || (await serveOwnBuild());
} catch (error) {
  console.error(`compare-computed-styles: ERROR — ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const startedAt = Date.now();
console.log(
  `compare-computed-styles: ${routes.length} route(s) in ${views.length} view(s), ${appearances.join(' + ')}, widths ${widths.join('px, ')}px, properties ${propertiesMode}`,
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
        for (const view of views) {
          const [beforePage, afterPage] = await Promise.all([
            openPage(beforeContext, beforeOrigin, view, appearance),
            openPage(afterContext, afterOrigin, view, appearance),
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
              snapshotForcedPseudoStates(beforeContext, beforePage, beforeOrigin, propertiesMode, beforeResting),
              snapshotForcedPseudoStates(afterContext, afterPage, afterOrigin, propertiesMode, afterResting),
            ]);

            for (const skip of beforeForced.skipped) {
              allSkipped.push({ origin: 'before', route: view.name, appearance, width, ...skip });
            }
            for (const skip of afterForced.skipped) {
              allSkipped.push({ origin: 'after', route: view.name, appearance, width, ...skip });
            }

            totalComparisons += Math.max(beforeResting.nodeCount, afterResting.nodeCount);
            const diffs = diffTrees(beforeResting, afterResting, { route: view.name, appearance, width });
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

const authoredDiffs = allDiffs.filter((d) => !d.isGeometry);
const geometryDiffs = allDiffs.filter((d) => d.isGeometry);

if (allDiffs.length > 0) {
  if (showFull && authoredDiffs.length > 0) {
    console.log(`\nAuthored differences (${authoredDiffs.length}):`);
    for (const diff of authoredDiffs) console.log(formatDiffLine(diff));
  }

  if (geometryDiffs.length > 0) {
    if (showGeometry) {
      console.log(`\nResolved geometry differences (${geometryDiffs.length}):`);
      for (const diff of geometryDiffs) console.log(formatDiffLine(diff));
    } else {
      console.log(
        `\nResolved geometry differences: ${geometryDiffs.length} (omitted; pass --geometry to list).`,
      );
    }
  }

  if (authoredDiffs.length > 0) {
    if (showFull) {
      const groups = buildGroupedSummary(authoredDiffs);
      console.log(`\nGrouped summary (${authoredDiffs.length} authored difference(s) in ${groups.length} group(s)):`);
      for (const group of groups) console.log(formatGroupedLine(group));
    } else {
      const lines = buildSummaryLines(authoredDiffs);
      console.log(`\nSummary (${authoredDiffs.length} authored difference(s) in ${lines.length} line(s)):`);
      for (const line of lines) console.log(line);
    }
  }

  console.error(
    `\ncompare-computed-styles: FAILED — ${authoredDiffs.length} authored + ${geometryDiffs.length} geometry difference(s) across ${totalComparisons} element snapshot(s) (${measuredPropertyCount} longhands, ${elapsedSec}s).`,
  );
  if (!showFull) console.error('Pass --full to print every difference.');
  process.exit(1);
}

console.log(
  `\ncompare-computed-styles: CLEAN — 0 differences across ${routes.length} route(s), ${appearances.length} appearance(s), ${widths.length} width(s) (${totalComparisons} element snapshots, ${measuredPropertyCount} longhands, ${allSkipped.length} Pass 2 skips, ${elapsedSec}s).`,
);
process.exit(0);
