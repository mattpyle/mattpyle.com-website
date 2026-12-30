export const CHART_W = 960;
export const CHART_H = 172;
export const CHART_BASE_Y = 126;
export const CHART_MAX_H = 104;

export const REQUEST_SERIES = Object.freeze([
  { key: 'disc', label: 'Discovery' },
  { key: 'md', label: 'Markdown' },
  { key: 'rpc', label: 'MCP & A2A' },
  { key: 'html', label: 'Bot HTML' },
]);

export const ALL_SERIES = Object.freeze([
  ...REQUEST_SERIES,
  { key: 'fail', label: 'Failed sigs' },
]);

/**
 * @typedef {'disc' | 'md' | 'rpc' | 'html' | 'fail'} SeriesKey
 * @typedef {{ fullLabel: string, tickDesk: string, tickPhone: string, disc: number, md: number, rpc: number, html: number, fail: number }} Bucket
 * @typedef {{ nodes: Array<{ id: string, col: number, tone: string }>, links: Array<{ id: string, from: string, to: string, val: number, tone: string }> }} FlowInput
 */

/** @param {number[]} vals */
export function sparkPoints(vals) {
  const w = 74;
  const h = 20;
  const max = Math.max(...vals, 1);
  const min = Math.min(...vals, 0);
  const rng = max - min || 1;
  return vals
    .map((v, i) => {
      const x = vals.length > 1 ? (i / (vals.length - 1)) * w : w / 2;
      const y = h - 3 - ((v - min) / rng) * (h - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

/** @param {number | null} diff */
export function formatDiff(diff) {
  if (diff === null) return '';
  return `${diff >= 0 ? '+' : ''}${diff.toFixed(1)} pp`;
}

/** @param {number} pct */
export function formatPct(pct) {
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

/**
 * @param {string} win
 * @param {{ prevRequestsPct: number | null, compareLabel: string }} headline
 */
export function requestsSub(win, headline) {
  if (headline.prevRequestsPct !== null) {
    return `${win} · ${formatPct(headline.prevRequestsPct)} vs ${headline.compareLabel}`;
  }
  return win;
}

/**
 * @param {boolean} includeSteward
 * @param {number} delta
 */
export function stewardBtnLabel(includeSteward, delta) {
  const formatted = delta.toLocaleString('en-GB');
  if (includeSteward) {
    return delta > 0 ? `Self-audits: +${formatted}` : 'Self-audits: on';
  }
  return delta > 0 ? `Self-audits: off (${formatted} hidden)` : 'Self-audits: off';
}

/**
 * @param {number} total
 * @param {number} failedTotal
 */
export function hourDetailTotal(total, failedTotal) {
  if (failedTotal > 0) {
    return `Total: ${total} requests (${failedTotal} failed sigs)`;
  }
  return `Total: ${total} requests`;
}

/**
 * @param {Bucket} bucket
 * @param {Set<string>} hiddenSeries
 */
export function formatBucketReadout(bucket, hiddenSeries) {
  const visibleReq = REQUEST_SERIES.filter((s) => !hiddenSeries.has(s.key));
  const failVisible = !hiddenSeries.has('fail');
  if (visibleReq.length === 0) {
    return `${bucket.fullLabel}: ${failVisible ? bucket.fail : 0} failed sigs`;
  }
  const reqSum = visibleReq.reduce((acc, s) => acc + bucket[/** @type {keyof Bucket} */ (s.key)], 0);
  const parts = visibleReq
    .filter((s) => Number(bucket[/** @type {keyof Bucket} */ (s.key)]) > 0)
    .map((s) => `${bucket[/** @type {keyof Bucket} */ (s.key)]} ${s.label}`);
  let text = `${bucket.fullLabel}: ${reqSum} requests${parts.length ? ` (${parts.join(', ')})` : ''}`;
  if (failVisible && bucket.fail > 0) {
    text += ` · ${bucket.fail} failed sigs`;
  }
  return text;
}

/**
 * @param {Bucket[]} buckets
 * @param {Set<string>} hiddenSeries
 * @param {number | null} selectedBarIdx
 */
export function computeChartGeometry(buckets, hiddenSeries, selectedBarIdx) {
  const visibleReq = REQUEST_SERIES.filter((s) => !hiddenSeries.has(s.key));
  const failVisible = !hiddenSeries.has('fail');
  let rawPeak = 0;
  let reqPeak = 0;
  for (const b of buckets) {
    const reqSum = visibleReq.reduce((acc, s) => acc + Number(b[/** @type {keyof Bucket} */ (s.key)] ?? 0), 0);
    if (reqSum > reqPeak) reqPeak = reqSum;
    const candidate = Math.max(reqSum, failVisible ? b.fail : 0);
    if (candidate > rawPeak) rawPeak = candidate;
  }
  const maxBucket = Math.max(1, rawPeak);
  const step = CHART_W / Math.max(1, buckets.length);
  const gap = buckets.length > 20 ? 3 : 6;
  const barW = Math.max(6, step - gap);

  /** @type {Array<{ x: string, y: string, w: string, h: string, key: string, dimmed: boolean, idx: number }>} */
  const rects = [];
  /** @type {Array<{ x: string, y: number, w: string, h: number, idx: number, label: string }>} */
  const hits = [];
  /** @type {Array<{ x: string, desk: string, phone: string }>} */
  const ticks = [];

  buckets.forEach((b, idx) => {
    const x = idx * step + (step - barW) / 2;
    const dimmed = selectedBarIdx !== null && selectedBarIdx !== idx;
    const reqSum = visibleReq.reduce((acc, s) => acc + Number(b[/** @type {keyof Bucket} */ (s.key)] ?? 0), 0);
    const hasFail = failVisible && b.fail > 0;
    const hasReq = visibleReq.length > 0 && reqSum > 0;

    if (hasReq) {
      const failSlot = hasFail ? Math.min(8, Math.max(4, Math.round(barW * 0.18))) : 0;
      const reqW = hasFail && barW > failSlot + 4 ? barW - failSlot - 2 : barW;
      let curY = CHART_BASE_Y;
      for (const s of visibleReq) {
        const val = Number(b[/** @type {keyof Bucket} */ (s.key)] ?? 0);
        if (val <= 0) continue;
        const segH = Math.max(3, Math.round((val / maxBucket) * CHART_MAX_H));
        curY -= segH;
        rects.push({ x: x.toFixed(1), y: curY.toFixed(1), w: reqW.toFixed(1), h: String(segH), key: s.key, dimmed, idx });
      }
      if (hasFail) {
        const failW = barW > failSlot + 4 ? failSlot : Math.max(3, Math.round(barW * 0.25));
        const failH = Math.max(3, Math.round((b.fail / maxBucket) * CHART_MAX_H));
        rects.push({
          x: (x + barW - failW).toFixed(1),
          y: (CHART_BASE_Y - failH).toFixed(1),
          w: failW.toFixed(1),
          h: String(failH),
          key: 'fail',
          dimmed,
          idx,
        });
      }
    } else if (hasFail) {
      const failH = Math.max(3, Math.round((b.fail / maxBucket) * CHART_MAX_H));
      rects.push({
        x: x.toFixed(1),
        y: (CHART_BASE_Y - failH).toFixed(1),
        w: barW.toFixed(1),
        h: String(failH),
        key: 'fail',
        dimmed,
        idx,
      });
    }

    hits.push({
      x: (idx * step + 2).toFixed(1),
      y: 2,
      w: Math.max(4, step - 4).toFixed(1),
      h: CHART_BASE_Y - 4,
      idx,
      label: formatBucketReadout(b, hiddenSeries),
    });

    if (b.tickDesk || b.tickPhone) {
      ticks.push({ x: (x + barW / 2).toFixed(1), desk: b.tickDesk, phone: b.tickPhone });
    }
  });

  const onlyFail = visibleReq.length === 0;
  return {
    peakValue: rawPeak,
    peakLabel: onlyFail ? `Peak: ${rawPeak} failed sigs` : `Peak: ${reqPeak} requests`,
    maxBucket,
    rects,
    hits,
    ticks,
  };
}

/** @param {{ total: number, sharePct: number, rows: Array<{ name: string, count: number, sharePct: number }> }} unnamed */
export function formatUnnamedClients(unnamed) {
  if (!unnamed || unnamed.total <= 0) return '';
  const parts = unnamed.rows.map((r) => `${r.count.toLocaleString('en-GB')} ${r.name}`).join(', ');
  return `Plus ${unnamed.total.toLocaleString('en-GB')} unnamed requests (${unnamed.sharePct}%): ${parts}.`;
}

/** @param {Array<{ client: string }>} rows */
export function uniqueClientSummary(rows) {
  return [...new Set(rows.map((r) => r.client))].join(', ');
}

/** @param {FlowInput} flow */
export function layoutFlow(flow) {
  const colX = [10, 355, 700];
  const nodeW = 200;
  const svgH = 290;
  const topPad = 28;
  const usableH = svgH - topPad - 10;
  /** @type {Map<string, { id: string, col: number, tone: string, x: number, y: number, h: number, vol: number }>} */
  const pos = new Map();

  for (const col of [0, 1, 2]) {
    const list = flow.nodes.filter((n) => n.col === col);
    if (list.length === 0) continue;
    const gap = 12;
    const h = (usableH - gap * (list.length - 1)) / list.length;
    list.forEach((n, i) => {
      const inSum = flow.links.filter((l) => l.to === n.id).reduce((a, l) => a + l.val, 0);
      const outSum = flow.links.filter((l) => l.from === n.id).reduce((a, l) => a + l.val, 0);
      pos.set(n.id, { ...n, x: colX[col], y: topPad + i * (h + gap), h, vol: Math.max(inSum, outSum) });
    });
  }

  const maxVal = Math.max(1, ...flow.links.map((l) => l.val));
  const paths = flow.links
    .map((l) => {
      const a = pos.get(l.from);
      const b = pos.get(l.to);
      if (!a || !b) return null;
      const x1 = a.x + nodeW;
      const y1 = a.y + a.h / 2;
      const x2 = b.x;
      const y2 = b.y + b.h / 2;
      const cx = (x1 + x2) / 2;
      const sw = Math.max(3, (l.val / maxVal) * 24);
      return {
        id: l.id,
        from: l.from,
        to: l.to,
        val: l.val,
        tone: l.tone,
        d: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
        sw: sw.toFixed(1),
      };
    })
    .filter((p) => p !== null);

  return { nodes: [...pos.values()], paths, nodeW, svgH };
}
