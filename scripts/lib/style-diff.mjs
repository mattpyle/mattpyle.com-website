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

/** The tags below an element, nested. Classes, ids and text are left out. */
function tagTree(node) {
  return node.children.map((child) => `${child.tag}(${tagTree(child)})`).join('');
}

function classKey(node) {
  return `${node.tag}|${node.classes.join('.')}`;
}

function identityKey(node) {
  return `${classKey(node)}|${node.hint}|${tagTree(node)}`;
}

/**
 * How far a bare element and a wrapper's child look like the same element, both without an id:
 * `exact` classes and all, or `renamed`, which needs an element below them to vouch for it.
 */
const SAME_ELEMENT = {
  exact: (x, y) => identityKey(x) === identityKey(y),
  renamed: (x, y) =>
    x.children.length > 0 && x.tag === y.tag && x.hint === y.hint && tagTree(x) === tagTree(y),
};

/**
 * Find wrappers around elements with no id. `outer` is the side that has the wrapper, `inner` the
 * side where the element stands bare: after and before for a wrapper added, the reverse for one
 * removed. Only a match with one possible answer is returned; the rest stay removed and inserted.
 * The parents are the paired elements whose children these are.
 */
function matchWrapped(inner, innerGap, outer, outerGap, innerParent, outerParent) {
  const known = new Set(inner.map((n) => `${classKey(n)}|${tagTree(n)}`));
  // A wrapper is new only when its side has more elements of its tag and classes than the other.
  // Otherwise it is an existing element that gained a child, and its own styles need comparing.
  const count = (nodes, key) => nodes.filter((n) => classKey(n) === key).length;
  const isExtra = (n) => count(outer, classKey(n)) > count(inner, classKey(n));
  // Parents paired under different classes may be a wrapper paired with the element it holds.
  // A child with the bare parent's classes is then that parent one level down, not a new wrapper.
  const movedDown =
    innerParent && classKey(innerParent) !== classKey(outerParent) ? classKey(innerParent) : null;
  const children = [];
  for (const wi of outerGap) {
    if (classKey(outer[wi]) === movedDown) continue;
    if (!isExtra(outer[wi]) || known.has(`${classKey(outer[wi])}|${tagTree(outer[wi])}`)) continue;
    outer[wi].children.forEach((node, childIdx) => {
      if (!node.id) children.push({ wi, childIdx, node });
    });
  }

  const matches = [];
  const taken = new Set();
  const wrappers = new Set();
  for (const same of [SAME_ELEMENT.exact, SAME_ELEMENT.renamed]) {
    const bare = innerGap.filter((i) => !inner[i].id && !taken.has(i));
    const free = children.filter((c) => !taken.has(c));
    const found = [];
    for (const i of bare) {
      const candidates = free.filter((c) => same(inner[i], c.node));
      if (candidates.length !== 1) continue;
      const [c] = candidates;
      if (bare.filter((j) => same(inner[j], c.node)).length !== 1) continue;
      // Same tag and classes as the element: more likely that element, with a new element inside.
      if (classKey(outer[c.wi]) === classKey(inner[i])) continue;
      // A bare copy on the wrapper's side, that no other element explains, could be this one.
      const rival = outerGap.some(
        (oi) =>
          oi !== c.wi &&
          !wrappers.has(oi) &&
          same(inner[i], outer[oi]) &&
          !innerGap.some((j) => j !== i && identityKey(inner[j]) === identityKey(outer[oi])),
      );
      if (!rival) found.push({ i, c });
    }
    for (const { i, c } of found) {
      taken.add(i);
      taken.add(c);
      wrappers.add(c.wi);
      matches.push({ innerIdx: i, outerIdx: c.wi, childIdx: c.childIdx });
    }
  }
  return matches;
}

/**
 * Align two sibling arrays `B` and `A` into ordered operations:
 * - `{ type: 'pair', bIdx, aIdx }`
 * - `{ type: 'wrap', aIdx, matches: [{ bIdx, aChildIdx }] }` (wrapper inserted around old elements)
 * - `{ type: 'unwrap', bIdx, matches: [{ bChildIdx, aIdx }] }` (wrapper removed from around them)
 * - `{ type: 'remove', bIdx }`
 * - `{ type: 'insert', aIdx }`
 */
export function alignChildren(B, A, bParent, aParent) {
  const matchedAForB = new Map();
  const matchedBForA = new Map();

  // Elements a wrapper operation holds; the class passes leave them alone.
  const wrapped = new Set();
  const claimedB = new Set();
  const claimedA = new Set();
  const wrapOps = [];

  function addAnchors(bStart, bEnd, aStart, aEnd, keyFn) {
    const bSlice = B.slice(bStart, bEnd);
    const aSlice = A.slice(aStart, aEnd);
    const free = (node) => (wrapped.has(node) ? null : keyFn(node));
    for (const [bi, ai] of lcsMatch(bSlice, aSlice, free)) {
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
  // Wrapper pass: insert/remove around elements with no id, ahead of the class passes, which
  // would otherwise pair a wrapped element with an unwrapped neighbour of the same class.
  function claimWrapper(type, bIndexes, aIndexes, order, op) {
    for (const bi of bIndexes) {
      claimedB.add(bi);
      wrapped.add(B[bi]);
    }
    for (const ai of aIndexes) {
      claimedA.add(ai);
      wrapped.add(A[ai]);
    }
    wrapOps.push({ order, type, ...op });
  }

  function runWrapperPass() {
    const ids = [[-1, -1], ...[...matchedAForB.entries()].sort((x, y) => x[0] - y[0]), [B.length, A.length]];
    for (let k = 0; k < ids.length - 1; k++) {
      const range = (from, to) => Array.from({ length: Math.max(0, to - from - 1) }, (_, n) => from + 1 + n);
      const bGap = range(ids[k][0], ids[k + 1][0]);
      const aGap = range(ids[k][1], ids[k + 1][1]);

      const added = Map.groupBy(matchWrapped(B, bGap, A, aGap, bParent, aParent), (m) => m.outerIdx);
      for (const [ai, found] of added) {
        const matches = found
          .map((m) => ({ bIdx: m.innerIdx, aChildIdx: m.childIdx }))
          .sort((x, y) => x.bIdx - y.bIdx);
        claimWrapper('wrap', matches.map((m) => m.bIdx), [ai], matches[0].bIdx, { aIdx: ai, matches });
      }

      const removed = Map.groupBy(
        matchWrapped(
          A,
          aGap.filter((ai) => !claimedA.has(ai)),
          B,
          bGap.filter((bi) => !claimedB.has(bi)),
          aParent,
          bParent,
        ),
        (m) => m.outerIdx,
      );
      for (const [bi, found] of removed) {
        const matches = found
          .map((m) => ({ bChildIdx: m.childIdx, aIdx: m.innerIdx }))
          .sort((x, y) => x.bChildIdx - y.bChildIdx);
        claimWrapper('unwrap', [bi], matches.map((m) => m.aIdx), bi, { bIdx: bi, matches });
      }
    }
  }
  runWrapperPass();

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
    for (let bi = anchors[k][0] + 1; bi < anchors[k + 1][0]; bi++) {
      if (!claimedB.has(bi)) bGap.push(bi);
    }
    const aGap = [];
    for (let ai = anchors[k][1] + 1; ai < anchors[k + 1][1]; ai++) {
      if (!claimedA.has(ai)) aGap.push(ai);
    }

    const usedB = new Set();
    const usedA = new Set();
    const gapOps = wrapOps.filter((op) => op.order > anchors[k][0] && op.order < anchors[k + 1][0]);

    // Pass C: wrapper insert/remove around direct children with matching tag#id. A wrapper that
    // already holds one element takes its siblings too.
    const idChild = (wrapper, node) =>
      wrapper.children.findIndex((c) => c.id === node.id && c.tag === node.tag);
    function addWrapOp(op) {
      wrapOps.push(op);
      gapOps.push(op);
    }
    for (const bi of bGap) {
      if (usedB.has(bi) || !B[bi].id) continue;
      const held = wrapOps.find((op) => op.type === 'wrap' && idChild(A[op.aIdx], B[bi]) !== -1);
      if (held) {
        usedB.add(bi);
        held.matches.push({ bIdx: bi, aChildIdx: idChild(A[held.aIdx], B[bi]) });
        continue;
      }
      const ai = aGap.find((i) => !usedA.has(i) && idChild(A[i], B[bi]) !== -1);
      if (ai === undefined) continue;
      usedB.add(bi);
      usedA.add(ai);
      addWrapOp({ order: bi, type: 'wrap', aIdx: ai, matches: [{ bIdx: bi, aChildIdx: idChild(A[ai], B[bi]) }] });
    }
    for (const ai of aGap) {
      if (usedA.has(ai) || !A[ai].id) continue;
      const held = wrapOps.find((op) => op.type === 'unwrap' && idChild(B[op.bIdx], A[ai]) !== -1);
      if (held) {
        usedA.add(ai);
        held.matches.push({ bChildIdx: idChild(B[held.bIdx], A[ai]), aIdx: ai });
        continue;
      }
      const bi = bGap.find((i) => !usedB.has(i) && idChild(B[i], A[ai]) !== -1);
      if (bi === undefined) continue;
      usedB.add(bi);
      usedA.add(ai);
      addWrapOp({ order: bi, type: 'unwrap', bIdx: bi, matches: [{ bChildIdx: idChild(B[bi], A[ai]), aIdx: ai }] });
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

  /** One line for an element on one side only; its subtree is not compared. */
  function recordElement(node, parentPath, siblings, before, after) {
    const path = childPath(parentPath, node, siblings);
    const label = classLabel(node);
    const added = before === '<missing>';
    record(
      label ? `${path} [${label}]` : path,
      elementKindLabel(added ? null : node, added ? node : null),
      '<element>',
      before,
      after,
      false,
    );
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
    const ops = alignChildren(bNode.children, aNode.children, bNode, aNode);
    for (const op of ops) {
      if (op.type === 'pair') {
        const bc = bNode.children[op.bIdx];
        const ac = aNode.children[op.aIdx];
        const nextPath = childPath(structuralPath, ac, aNode.children);
        comparePair(bc, ac, nextPath);
      } else if (op.type === 'wrap') {
        const wrapper = aNode.children[op.aIdx];
        const wrapPath = childPath(structuralPath, wrapper, aNode.children);
        recordElement(wrapper, structuralPath, aNode.children, '<missing>', '<present> (wrapper)');
        for (const { bIdx, aChildIdx } of op.matches) {
          const child = wrapper.children[aChildIdx];
          comparePair(bNode.children[bIdx], child, childPath(wrapPath, child, wrapper.children));
        }
        wrapper.children.forEach((extra, ci) => {
          if (op.matches.some((m) => m.aChildIdx === ci)) return;
          recordElement(extra, wrapPath, wrapper.children, '<missing>', '<present>');
        });
      } else if (op.type === 'unwrap') {
        const wrapper = bNode.children[op.bIdx];
        const wrapPath = childPath(structuralPath, wrapper, bNode.children);
        recordElement(wrapper, structuralPath, bNode.children, '<present> (wrapper)', '<missing>');
        for (const { bChildIdx, aIdx } of op.matches) {
          const ac = aNode.children[aIdx];
          comparePair(wrapper.children[bChildIdx], ac, childPath(structuralPath, ac, aNode.children));
        }
        wrapper.children.forEach((extra, ci) => {
          if (op.matches.some((m) => m.bChildIdx === ci)) return;
          recordElement(extra, wrapPath, wrapper.children, '<present>', '<missing>');
        });
      } else if (op.type === 'remove') {
        recordElement(bNode.children[op.bIdx], structuralPath, bNode.children, '<present>', '<missing>');
      } else if (op.type === 'insert') {
        recordElement(aNode.children[op.aIdx], structuralPath, aNode.children, '<missing>', '<present>');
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
