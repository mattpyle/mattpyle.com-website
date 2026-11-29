#!/usr/bin/env node
/**
 * Compare computed styles of every element across two served builds of the site.
 *
 * WHY THIS EXISTS. Moving base element rules into `@layer base` or extracting shared components
 * into `@layer components` changes cascade precedence silently: a layered rule loses to every
 * unlayered rule regardless of specificity, and a broken link colour or dropped transition can
 * hide in a screenshot. This script compares computed values across every route, appearance, and
 * viewport width, in resting state, `::before`/`::after`, `::selection`, `:focus-visible`, and
 * `:hover`.
 *
 * It builds nothing itself and takes any two HTTP(S) origins (local `serve-built-site.mjs`
 * servers or remote deployments).
 *
 * Usage:
 *   node scripts/compare-computed-styles.mjs --before http://127.0.0.1:4321 --after http://127.0.0.1:4322
 *   npm run compare:styles -- --before http://127.0.0.1:4321 --after http://127.0.0.1:4322 [--properties all|base] [--routes /,/writing] [--hover-selector "<css>"] [--geometry]
 *
 * Modes (`--properties`):
 *   - `all` (default): every computed CSS longhand exposed by Chromium on every element, on every
 *     painted `::before` and `::after` pseudo-element, and on forced `:focus-visible` and `:hover`
 *     states, plus `::selection`. Use for component extractions and shared-style refactors.
 *   - `base`: only the 34 longhands set by `global.css`'s base rules plus `::before`/`::after`
 *     `box-sizing`, `::selection`, `:focus-visible` outline longhands, and `a:hover` colour.
 *     Faster when a change touches only `@layer base` element defaults.
 *
 * Tree alignment & reporting:
 *   - Children of each parent are aligned by `tag#id`, then LCS on `tag + classes + hint`, then
 *     `tag + classes`, then `#id` wrapper unwrap, then same-tag order. Inserted or removed
 *     elements are reported once without recursing into their subtrees; class names are printed
 *     as a display label only.
 *   - Appeared or removed `::before`/`::after` pseudo-elements print as a single line rather than
 *     one line per longhand.
 *   - Forced `:hover` and `:focus-visible` differences print only when they differ from the
 *     resting values on that element.
 *   - Resolved position and origin geometry (`top`, `right`, `bottom`, `left`, `inset-*`,
 *     `transform-origin`, `perspective-origin`) is counted separately and omitted from the listing
 *     by default (it still fails the run when non-zero); pass `--geometry` to list it. Box sizes
 *     and grid tracks (`width`, `height`, `inline-size`, `block-size`, `grid-template-rows`,
 *     `grid-template-columns`) stay in the authored listing and grouped summary.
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
function hasFlag(name) {
  return args.includes(`--${name}`);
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

const customHoverSelector = flag('hover-selector');
const showGeometry = hasFlag('geometry');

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

/**
 * Resolved position and origin properties that shift on every box below a moved element.
 * Counted separately and omitted from output by default (still fails the run when non-zero);
 * pass `--geometry` to list these lines as well. Box sizes and grid tracks stay in the authored
 * listing and grouped summary because components set them deliberately.
 */
const RESOLVED_GEOMETRY_PROPERTIES = new Set([
  'top',
  'right',
  'bottom',
  'left',
  'inset-block-start',
  'inset-block-end',
  'inset-inline-start',
  'inset-inline-end',
  'transform-origin',
  'perspective-origin',
]);

const FOCUS_VISIBLE_SELECTOR = 'a, button, input, select, summary, textarea, [tabindex]';
const HOVER_SELECTOR_BASE = 'a';
/**
 * General default `:hover` target for `--properties all`: covers every `<a>`, every `<h2>`, and
 * every heading-row wrapper `div` and its direct children without naming component classes.
 * Override with `--hover-selector "<css>"` when a refactor targets another interactive element.
 */
const HOVER_SELECTOR_ALL = 'a, h2, div:has(> h2), div:has(> h2) > *';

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
 * Pass 1: Resting computed styles captured as a DOM tree from `html` and `body` down, plus
 * `::before`/`::after` and `::selection`.
 *
 * Active CSS animations are settled deterministically before reading so animated properties
 * (`transform` on `riseIn`/`barGrow`/`retro-marquee`, `filter` on `retro-hue`) do not race
 * between builds: finite animations jump to their finished state and infinite animations pause
 * at `currentTime = 0`, leaving `animation-duration` and `transition-duration` untouched.
 */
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
            /* ignore */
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

/**
 * Pass 2: Force `:focus-visible` and `:hover` with no visibility filter (closed `<details>`
 * children included), attaching results directly to the captured DOM tree nodes by `domPath`.
 *
 * Uses `reducedMotion: 'reduce'` (only after Pass 1 has recorded resting `transition-*`) plus
 * `el.getAnimations().forEach((a) => a.finish())` so transitions settle synchronously with zero
 * CSP-blocked injected stylesheets.
 */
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

function classLabel(node) {
  return node.classes.length ? `.${node.classes.join('.')}` : '';
}

function formatClassesDiff(beforeLabel, afterLabel) {
  if (beforeLabel && afterLabel) {
    return beforeLabel === afterLabel ? `[${beforeLabel}]` : `[${beforeLabel} -> ${afterLabel}]`;
  }
  if (beforeLabel && !afterLabel) return `[${beforeLabel} -> (none)]`;
  if (!beforeLabel && afterLabel) return `[(none) -> ${afterLabel}]`;
  return '';
}

function structuralSegment(node, siblings) {
  if (node.domPath === 'html') return 'html';
  if (node.id) return `${node.tag}#${node.id}`;
  const sameTag = siblings.filter((s) => s.tag === node.tag);
  if (sameTag.length > 1) {
    return `${node.tag}:nth-of-type(${sameTag.indexOf(node) + 1})`;
  }
  return node.tag;
}

function childPath(parentPath, node, siblings) {
  const seg = structuralSegment(node, siblings);
  if (node.id || !parentPath) return seg;
  return `${parentPath} > ${seg}`;
}

function elementKindLabel(beforeNode, afterNode) {
  const tag = (afterNode ?? beforeNode).tag;
  const bLabel = beforeNode ? classLabel(beforeNode) : '';
  const aLabel = afterNode ? classLabel(afterNode) : '';
  const cls = beforeNode && afterNode ? formatClassesDiff(bLabel, aLabel) : (bLabel || aLabel ? `[${bLabel || aLabel}]` : '');
  return cls ? `${tag} ${cls}` : tag;
}

/** Longest Common Subsequence returning matched index pairs `[bIdx, aIdx]` within sub-arrays. */
function lcsMatch(bItems, aItems, keyFn) {
  const m = bItems.length;
  const n = aItems.length;
  if (m === 0 || n === 0) return [];
  const bKeys = bItems.map(keyFn);
  const aKeys = aItems.map(keyFn);
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (bKeys[i] !== null && bKeys[i] === aKeys[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (bKeys[i] !== null && bKeys[i] === aKeys[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/**
 * Align two sibling arrays `B` and `A` into ordered operations:
 * - `{ type: 'pair', bIdx, aIdx }`
 * - `{ type: 'wrap', bIdx, aIdx, aChildIdx }` (wrapper inserted around a matched `#id` child)
 * - `{ type: 'unwrap', bIdx, aIdx, bChildIdx }` (wrapper removed from around a matched `#id` child)
 * - `{ type: 'remove', bIdx }`
 * - `{ type: 'insert', aIdx }`
 */
function alignChildren(B, A) {
  const matchedAForB = new Map();
  const matchedBForA = new Map();

  function addAnchors(bStart, bEnd, aStart, aEnd, keyFn) {
    const bSlice = B.slice(bStart, bEnd);
    const aSlice = A.slice(aStart, aEnd);
    for (const [bi, ai] of lcsMatch(bSlice, aSlice, keyFn)) {
      matchedAForB.set(bStart + bi, aStart + ai);
      matchedBForA.set(aStart + ai, bStart + bi);
    }
  }

  function runInGaps(keyFn) {
    const anchors = [[ -1, -1 ], ...[...matchedAForB.entries()].sort((x, y) => x[0] - y[0]), [ B.length, A.length ]];
    for (let k = 0; k < anchors.length - 1; k++) {
      const bStart = anchors[k][0] + 1;
      const bEnd = anchors[k + 1][0];
      const aStart = anchors[k][1] + 1;
      const aEnd = anchors[k + 1][1];
      if (bStart < bEnd && aStart < aEnd) {
        addAnchors(bStart, bEnd, aStart, aEnd, keyFn);
      }
    }
  }

  // Pass A: exact tag#id matches.
  runInGaps((node) => (node.id ? `${node.tag}#${node.id}` : null));
  // Pass B1: exact tag + classes + alignment hint (e.g. heading text or data-module).
  runInGaps((node) => (node.hint ? `${node.tag}|${node.classes.join('.')}|${node.hint}` : null));
  // Pass B2: exact tag + classes.
  runInGaps((node) => (node.classes.length ? `${node.tag}|${node.classes.join('.')}` : null));

  // Build ordered ops across remaining gaps, checking wrapper unwrap (#id) then same-tag order.
  const anchors = [[ -1, -1 ], ...[...matchedAForB.entries()].sort((x, y) => x[0] - y[0]), [ B.length, A.length ]];
  const ops = [];

  for (let k = 0; k < anchors.length - 1; k++) {
    if (k > 0) {
      ops.push({ type: 'pair', bIdx: anchors[k][0], aIdx: anchors[k][1] });
    }
    const bGap = [];
    for (let bi = anchors[k][0] + 1; bi < anchors[k + 1][0]; bi++) bGap.push(bi);
    const aGap = [];
    for (let ai = anchors[k][1] + 1; ai < anchors[k + 1][1]; ai++) aGap.push(ai);

    const usedB = new Set();
    const usedA = new Set();
    const gapOps = [];

    // Pass C: wrapper insert/remove around a direct child with matching tag#id.
    for (const bi of bGap) {
      if (usedB.has(bi) || !B[bi].id) continue;
      for (const ai of aGap) {
        if (usedA.has(ai)) continue;
        const aChildIdx = A[ai].children.findIndex((c) => c.id === B[bi].id && c.tag === B[bi].tag);
        if (aChildIdx !== -1) {
          usedB.add(bi);
          usedA.add(ai);
          gapOps.push({ order: bi, type: 'wrap', bIdx: bi, aIdx: ai, aChildIdx });
          break;
        }
      }
    }
    for (const ai of aGap) {
      if (usedA.has(ai) || !A[ai].id) continue;
      for (const bi of bGap) {
        if (usedB.has(bi)) continue;
        const bChildIdx = B[bi].children.findIndex((c) => c.id === A[ai].id && c.tag === A[ai].tag);
        if (bChildIdx !== -1) {
          usedB.add(bi);
          usedA.add(ai);
          gapOps.push({ order: bi, type: 'unwrap', bIdx: bi, aIdx: ai, bChildIdx });
          break;
        }
      }
    }

    // Pass D: same-tag pairing in document order (handles class renames like .wm-sr-only -> .sr-only).
    const remB = bGap.filter((bi) => !usedB.has(bi));
    const remA = aGap.filter((ai) => !usedA.has(ai));
    for (const [biRel, aiRel] of lcsMatch(remB.map((bi) => B[bi]), remA.map((ai) => A[ai]), (node) => node.tag)) {
      const bi = remB[biRel];
      const ai = remA[aiRel];
      usedB.add(bi);
      usedA.add(ai);
      gapOps.push({ order: bi, type: 'pair', bIdx: bi, aIdx: ai });
    }

    // Pass E: unmatched removals and insertions (emitted once, no subtree recursion).
    for (const bi of bGap) {
      if (!usedB.has(bi)) gapOps.push({ order: bi, type: 'remove', bIdx: bi });
    }
    for (const ai of aGap) {
      if (!usedA.has(ai)) gapOps.push({ order: B.length + ai, type: 'insert', aIdx: ai });
    }

    gapOps.sort((x, y) => x.order - y.order);
    ops.push(...gapOps);
  }

  return ops;
}

function diffTrees(beforeSnap, afterSnap, contextInfo) {
  const diffs = [];
  const propNames = beforeSnap.propNames;
  const pseudoPropNames = beforeSnap.pseudoPropNames;
  const propIndex = new Map(propNames.map((p, i) => [p, i]));

  function record(selector, elementKind, property, before, after, isGeometry) {
    diffs.push({
      ...contextInfo,
      selector,
      elementKind,
      property,
      before,
      after,
      isGeometry,
    });
  }

  function comparePair(bNode, aNode, structuralPath) {
    const cls = formatClassesDiff(classLabel(bNode), classLabel(aNode));
    const displaySelector = cls ? `${structuralPath} ${cls}` : structuralPath;
    const kind = elementKindLabel(bNode, aNode);

    // 1. Resting properties.
    for (let i = 0; i < propNames.length; i++) {
      const prop = propNames[i];
      if (bNode.resting[i] !== aNode.resting[i]) {
        record(
          displaySelector,
          kind,
          prop,
          bNode.resting[i],
          aNode.resting[i],
          RESOLVED_GEOMETRY_PROPERTIES.has(prop),
        );
      }
    }

    // 2. ::before / ::after (single line when appeared or removed).
    for (const pseudo of ['::before', '::after']) {
      const bp = bNode.pseudos[pseudo];
      const ap = aNode.pseudos[pseudo];
      if (!bp && ap) {
        record(displaySelector, kind, pseudo, '<absent>', `<present> (content: ${ap.content})`, false);
      } else if (bp && !ap) {
        record(displaySelector, kind, pseudo, `<present> (content: ${bp.content})`, '<absent>', false);
      } else if (bp && ap) {
        for (let i = 0; i < pseudoPropNames.length; i++) {
          const prop = pseudoPropNames[i];
          if (bp.values[i] !== ap.values[i]) {
            record(
              displaySelector,
              kind,
              `${pseudo} ${prop}`,
              bp.values[i],
              ap.values[i],
              RESOLVED_GEOMETRY_PROPERTIES.has(prop),
            );
          }
        }
      }
    }

    // 3. ::selection.
    for (let i = 0; i < SELECTION_PROPERTIES.length; i++) {
      if (bNode.selection[i] !== aNode.selection[i]) {
        record(
          displaySelector,
          kind,
          `::selection ${SELECTION_PROPERTIES[i]}`,
          bNode.selection[i],
          aNode.selection[i],
          false,
        );
      }
    }

    // 4. Forced states (:focus-visible, :hover): report only when differing from resting.
    const forcedStates = new Set([...Object.keys(bNode.forced), ...Object.keys(aNode.forced)]);
    for (const state of forcedStates) {
      const bf = bNode.forced[state];
      const af = aNode.forced[state];
      if (!bf || !af) continue;
      for (let i = 0; i < bf.props.length; i++) {
        const prop = bf.props[i];
        const bVal = bf.values[i];
        const aVal = af.values[i];
        if (bVal === aVal) continue;
        const rIdx = propIndex.get(prop);
        if (rIdx !== undefined && bVal === bNode.resting[rIdx] && aVal === aNode.resting[rIdx]) {
          continue;
        }
        record(
          displaySelector,
          kind,
          `${state} ${prop}`,
          bVal,
          aVal,
          RESOLVED_GEOMETRY_PROPERTIES.has(prop),
        );
      }
    }

    // 5. Align and recurse into children.
    const ops = alignChildren(bNode.children, aNode.children);
    for (const op of ops) {
      if (op.type === 'pair') {
        const bc = bNode.children[op.bIdx];
        const ac = aNode.children[op.aIdx];
        const nextPath = childPath(structuralPath, ac, aNode.children);
        comparePair(bc, ac, nextPath);
      } else if (op.type === 'wrap') {
        const bc = bNode.children[op.bIdx];
        const wrapper = aNode.children[op.aIdx];
        const wrapPath = childPath(structuralPath, wrapper, aNode.children);
        const wLabel = classLabel(wrapper);
        record(
          wLabel ? `${wrapPath} [${wLabel}]` : wrapPath,
          elementKindLabel(null, wrapper),
          '<element>',
          '<missing>',
          '<present> (wrapper)',
          false,
        );
        const wrappedChild = wrapper.children[op.aChildIdx];
        comparePair(bc, wrappedChild, childPath(wrapPath, wrappedChild, wrapper.children));
        for (let ci = 0; ci < wrapper.children.length; ci++) {
          if (ci === op.aChildIdx) continue;
          const extra = wrapper.children[ci];
          const ePath = childPath(wrapPath, extra, wrapper.children);
          const eLabel = classLabel(extra);
          record(
            eLabel ? `${ePath} [${eLabel}]` : ePath,
            elementKindLabel(null, extra),
            '<element>',
            '<missing>',
            '<present>',
            false,
          );
        }
      } else if (op.type === 'unwrap') {
        const wrapper = bNode.children[op.bIdx];
        const ac = aNode.children[op.aIdx];
        const wrapPath = childPath(structuralPath, wrapper, bNode.children);
        const wLabel = classLabel(wrapper);
        record(
          wLabel ? `${wrapPath} [${wLabel}]` : wrapPath,
          elementKindLabel(wrapper, null),
          '<element>',
          '<present> (wrapper)',
          '<missing>',
          false,
        );
        const unwrappedChild = wrapper.children[op.bChildIdx];
        comparePair(unwrappedChild, ac, childPath(structuralPath, ac, aNode.children));
      } else if (op.type === 'remove') {
        const bc = bNode.children[op.bIdx];
        const bPath = childPath(structuralPath, bc, bNode.children);
        const bLabel = classLabel(bc);
        record(
          bLabel ? `${bPath} [${bLabel}]` : bPath,
          elementKindLabel(bc, null),
          '<element>',
          '<present>',
          '<missing>',
          false,
        );
      } else if (op.type === 'insert') {
        const ac = aNode.children[op.aIdx];
        const aPath = childPath(structuralPath, ac, aNode.children);
        const aLabel = classLabel(ac);
        record(
          aLabel ? `${aPath} [${aLabel}]` : aPath,
          elementKindLabel(null, ac),
          '<element>',
          '<missing>',
          '<present>',
          false,
        );
      }
    }
  }

  comparePair(beforeSnap.tree, afterSnap.tree, 'html');
  return diffs;
}

function buildGroupedSummary(diffs) {
  const groups = new Map();
  for (const d of diffs) {
    const key = `${d.route}\0${d.appearance}\0${d.elementKind}\0${d.property}\0${d.before}\0${d.after}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        route: d.route,
        appearance: d.appearance,
        elementKind: d.elementKind,
        property: d.property,
        before: d.before,
        after: d.after,
        widths: new Set(),
        selectors: new Set(),
        count: 0,
      };
      groups.set(key, entry);
    }
    entry.widths.add(`${d.width}px`);
    entry.selectors.add(d.selector);
    entry.count++;
  }
  return [...groups.values()].sort((a, b) =>
    a.route.localeCompare(b.route) ||
    a.appearance.localeCompare(b.appearance) ||
    a.elementKind.localeCompare(b.elementKind) ||
    a.property.localeCompare(b.property),
  );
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
              snapshotForcedPseudoStates(beforeContext, beforePage, beforeOrigin, propertiesMode, beforeResting),
              snapshotForcedPseudoStates(afterContext, afterPage, afterOrigin, propertiesMode, afterResting),
            ]);

            for (const skip of beforeForced.skipped) {
              allSkipped.push({ origin: 'before', route, appearance, width, ...skip });
            }
            for (const skip of afterForced.skipped) {
              allSkipped.push({ origin: 'after', route, appearance, width, ...skip });
            }

            totalComparisons += Math.max(beforeResting.nodeCount, afterResting.nodeCount);
            const diffs = diffTrees(beforeResting, afterResting, { route, appearance, width });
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
  if (authoredDiffs.length > 0) {
    console.log(`\nAuthored differences (${authoredDiffs.length}):`);
    for (const diff of authoredDiffs) {
      console.log(
        `  [${diff.appearance} ${diff.width}px] ${diff.route} | ${diff.selector} | ${diff.property}: ${diff.before} -> ${diff.after}`,
      );
    }
  }

  if (geometryDiffs.length > 0) {
    if (showGeometry) {
      console.log(`\nResolved geometry differences (${geometryDiffs.length}):`);
      for (const diff of geometryDiffs) {
        console.log(
          `  [${diff.appearance} ${diff.width}px] ${diff.route} | ${diff.selector} | ${diff.property}: ${diff.before} -> ${diff.after}`,
        );
      }
    } else {
      console.log(
        `\nResolved geometry differences: ${geometryDiffs.length} (omitted; pass --geometry to list).`,
      );
    }
  }

  if (authoredDiffs.length > 0) {
    const summary = buildGroupedSummary(authoredDiffs);
    console.log(`\nGrouped summary (${authoredDiffs.length} authored difference(s) in ${summary.length} group(s)):`);
    for (const g of summary) {
      const widthList = [...g.widths].sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).join(',');
      const elementLabel = g.selectors.size === 1 ? [...g.selectors][0] : g.elementKind;
      console.log(
        `  [${g.appearance} ${widthList}] ${g.route} | ${elementLabel} | ${g.property}: ${g.before} -> ${g.after} (x${g.count})`,
      );
    }
  }

  console.error(
    `\ncompare-computed-styles: FAILED — ${authoredDiffs.length} authored + ${geometryDiffs.length} geometry difference(s) across ${totalComparisons} element snapshot(s) (${measuredPropertyCount} longhands, ${elapsedSec}s).`,
  );
  process.exit(1);
}

console.log(
  `\ncompare-computed-styles: CLEAN — 0 differences across ${routes.length} route(s), ${appearances.length} appearance(s), ${widths.length} width(s) (${totalComparisons} element snapshots, ${measuredPropertyCount} longhands, ${allSkipped.length} Pass 2 skips, ${elapsedSec}s).`,
);
