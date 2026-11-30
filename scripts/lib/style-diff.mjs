/**
 * Pairing, diff and summary code for `scripts/compare-computed-styles.mjs`.
 *
 * Pure functions over the element trees that script captures: importing this file starts no
 * browser and reads no command-line argument, so `tests/compare-styles-diff.test.mjs` can call it.
 */

export const SELECTION_PROPERTIES = ['background-color', 'color', 'text-shadow'];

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
export function alignChildren(B, A) {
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

export function diffTrees(beforeSnap, afterSnap, contextInfo) {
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

export function buildGroupedSummary(diffs) {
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

/** One difference, as the `--full` and `--geometry` listings print it. */
export function formatDiffLine(d) {
  return `  [${d.appearance} ${d.width}px] ${d.route} | ${d.selector} | ${d.property}: ${d.before} -> ${d.after}`;
}

function linePrefix(g) {
  const widthList = [...g.widths].sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).join(',');
  const elementLabel = g.selectors.size === 1 ? [...g.selectors][0] : g.elementKind;
  return `  [${g.appearance} ${widthList}] ${g.route} | ${elementLabel} | `;
}

/** One group of identical before and after values. */
export function formatGroupedLine(g) {
  return `${linePrefix(g)}${g.property}: ${g.before} -> ${g.after} (x${g.count})`;
}

/**
 * The properties whose summary gives a range, also under a `::before`, `:hover` and the like.
 * Every box below a moved element has its own value here, so one line per pair of values floods.
 */
const SIZE_PROPERTIES = new Set([
  'width',
  'height',
  'inline-size',
  'block-size',
  'grid-template-rows',
  'grid-template-columns',
]);

/** Physical property -> the logical property that shares its line when both changed identically. */
const LOGICAL_TWIN = { height: 'block-size', width: 'inline-size' };

const PIXELS = /^-?(\d+|\d*\.\d+)px$/;

/**
 * The change in pixels of every value (or grid track) that moved, or null when the two cannot be
 * subtracted: a keyword, a percentage, or a different number of tracks.
 */
function pixelDeltas(before, after) {
  const b = before.split(' ');
  const a = after.split(' ');
  if (b.length !== a.length) return null;
  const deltas = [];
  for (let i = 0; i < b.length; i++) {
    if (b[i] === a[i]) continue;
    if (!PIXELS.test(b[i]) || !PIXELS.test(a[i])) return null;
    deltas.push(Math.round((parseFloat(a[i]) - parseFloat(b[i])) * 1000) / 1000);
  }
  return deltas.length > 0 ? deltas : null;
}

function signed(pixels) {
  return `${pixels > 0 ? '+' : ''}${pixels}px`;
}

function describeRange(deltas) {
  const min = Math.min(...deltas);
  const max = Math.max(...deltas);
  const range = min === max ? signed(min) : `${signed(min)} to ${signed(max)}`;
  return min < 0 && max > 0 ? `${range}, grows and shrinks` : range;
}

/** What a size group says after its property name. */
function describeSizeChange(group) {
  const range = describeRange(group.deltas);
  const [first] = group.pairs.values();
  return group.pairs.size === 1 ? `${first[0]} -> ${first[1]} (${range})` : range;
}

/**
 * The default summary, one string per line.
 *
 * A size property gets one line per route, appearance, element kind and property, with the count
 * and the range of the change. Everything else, and a size value that cannot be subtracted, gets
 * one line per pair of exact values. `height` and `block-size` (and `width` and `inline-size`)
 * share a line only when they differ on the same elements by the same values.
 */
export function buildSummaryLines(diffs) {
  const groups = new Map();
  for (const d of diffs) {
    const parts = d.property.split(' ');
    const name = parts.at(-1);
    const deltas = SIZE_PROPERTIES.has(name) ? pixelDeltas(d.before, d.after) : null;
    const key = [d.route, d.appearance, d.elementKind, d.property];
    if (!deltas) key.push(d.before, d.after);
    const id = key.join('\0');
    let group = groups.get(id);
    if (!group) {
      group = {
        route: d.route,
        appearance: d.appearance,
        elementKind: d.elementKind,
        property: d.property,
        before: d.before,
        after: d.after,
        state: parts.slice(0, -1).join(' '),
        name,
        isRange: Boolean(deltas),
        widths: new Set(),
        selectors: new Set(),
        pairs: new Map(),
        deltas: [],
        members: [],
        count: 0,
      };
      groups.set(id, group);
    }
    group.widths.add(`${d.width}px`);
    group.selectors.add(d.selector);
    group.members.push(`${d.width}\0${d.selector}\0${d.before}\0${d.after}`);
    group.count++;
    if (deltas) {
      group.deltas.push(...deltas);
      group.pairs.set(`${d.before}\0${d.after}`, [d.before, d.after]);
    }
  }

  // Groups that differ only by physical against logical name, with the same differences inside.
  const identity = (g, name) =>
    [g.route, g.appearance, g.elementKind, g.state, name, ...[...g.members].sort()].join('\0');
  const logical = new Map();
  for (const g of groups.values()) {
    if (Object.values(LOGICAL_TWIN).includes(g.name)) logical.set(identity(g, g.name), g);
  }
  const merged = new Set();
  for (const g of groups.values()) {
    const twin = LOGICAL_TWIN[g.name] && logical.get(identity(g, LOGICAL_TWIN[g.name]));
    if (twin) {
      g.mergedName = `${g.property}, ${twin.name}`;
      merged.add(twin);
    }
  }

  return [...groups.values()]
    .filter((g) => !merged.has(g))
    .sort(
      (a, b) =>
        a.route.localeCompare(b.route) ||
        a.appearance.localeCompare(b.appearance) ||
        a.elementKind.localeCompare(b.elementKind) ||
        a.property.localeCompare(b.property),
    )
    .map((g) => {
      const change = g.isRange ? describeSizeChange(g) : `${g.before} -> ${g.after}`;
      return `${linePrefix(g)}${g.mergedName ?? g.property}: ${change} (x${g.count})`;
    });
}
