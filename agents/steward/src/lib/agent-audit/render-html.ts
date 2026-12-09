import {
  DECISION_CLASSES,
  rankedFixes,
  stripControlChars,
  type AuditResult,
  type CheckEvidence,
  type CheckMetric,
  type CheckResult,
} from './result.js';

const STATUS_LABEL: Record<string, string> = {
  pass: 'Pass',
  fail: 'Fail',
  'not-applicable': 'Not applicable',
  error: 'Not judged',
};

const CATEGORY_LABEL: Record<string, string> = {
  crawlability: 'Crawlability',
  discovery: 'Discovery',
  'content-access': 'Content access',
  'rendered-experience': 'Rendered experience',
};

const DECISION_CLASS_LABEL: Record<string, string> = {
  provenBlocker: 'Proven blocker',
  bestPractice: 'Best practice',
  conditional: 'Conditional',
  emergingConvention: 'Emerging convention',
};

const SEVERITY_LABEL: Record<string, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? esc(status);
}

function severityLabel(severity: string): string {
  return SEVERITY_LABEL[severity] ?? esc(severity);
}

function cssToken(value: string): string {
  return /^[a-z][a-z0-9-]*$/.test(value) ? value : 'unknown';
}

export function esc(value: string): string {
  return stripControlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function href(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return esc(parsed.href);
}

function utcStamp(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function urlHtml(url: string): string {
  const safeHref = href(url);
  const text = `<code>${esc(url)}</code>`;
  return safeHref
    ? `<a href="${safeHref}" rel="noreferrer nofollow noopener">${text}</a>`
    : text;
}

function metricTile(check: CheckResult, metric: CheckMetric): string {
  const outOf =
    metric.unit === 'score'
      ? '<span class="tile-of"> / 100</span>'
      : metric.unit === 'ratio' && metric.outOf !== undefined
        ? `<span class="tile-of">/${esc(String(metric.outOf))}</span>`
        : '';
  const over =
    metric.pages === undefined
      ? ''
      : `<p class="tile-sample">over ${metric.pages} rendered page${metric.pages === 1 ? '' : 's'}</p>`;
  return [
    `<li class="tile status-${cssToken(check.status)}">`,
    `<p class="tile-label">${esc(metric.label)}</p>`,
    `<p class="tile-value">${esc(String(metric.value))}${outOf}</p>`,
    `<p class="tile-status">${statusLabel(check.status)}</p>`,
    over,
    '</li>',
  ].join('');
}

function evidenceHtml(evidence: CheckEvidence[]): string {
  if (evidence.length === 0) return '';
  const items = evidence.map((ev) => {
    const parts: string[] = [];
    const head: string[] = [];
    if (ev.url) head.push(urlHtml(ev.url));
    if (ev.status !== undefined) head.push(`<span class="ev-status">→ ${esc(String(ev.status))}</span>`);
    if (head.length > 0) parts.push(`<p class="ev-head">${head.join(' ')}</p>`);
    const headers = Object.entries(ev.headers ?? {});
    if (headers.length > 0) {
      parts.push(
        `<ul class="ev-headers">${headers
          .map(([k, v]) => `<li><code>${esc(k)}: ${esc(v)}</code></li>`)
          .join('')}</ul>`,
      );
    }
    if (ev.note) parts.push(`<p class="ev-note">${esc(ev.note)}</p>`);
    if (ev.excerpt) parts.push(`<blockquote class="ev-excerpt"><p>${esc(ev.excerpt)}</p></blockquote>`);
    return `<li>${parts.join('')}</li>`;
  });
  return [
    '<details class="evidence">',
    `<summary>Evidence (${evidence.length})</summary>`,
    `<ul class="ev-list">${items.join('')}</ul>`,
    '</details>',
  ].join('');
}

function fixHtml(check: CheckResult, index: number): string {
  return [
    '<li class="fix">',
    `<h3><span class="fix-n">${index + 1}.</span> ${esc(check.title)}</h3>`,
    '<p class="fix-meta">',
    `<span class="sev sev-${cssToken(check.severity)}">${severityLabel(check.severity)} severity</span> `,
    `<span class="cat">${esc(CATEGORY_LABEL[check.category] ?? check.category)}</span> `,
    `<code class="cid">${esc(check.id)}</code>`,
    '</p>',
    `<p class="observed"><strong>What was found:</strong> ${esc(check.observed)}</p>`,
    check.fix ? `<p class="fix-do"><strong>Fix:</strong> ${esc(check.fix)}</p>` : '',
    evidenceHtml(check.evidence),
    '</li>',
  ].join('');
}

function checkRowHtml(check: CheckResult): string {
  return [
    '<tr>',
    `<td><span class="pill status-${cssToken(check.status)}">${statusLabel(check.status)}</span></td>`,
    `<td>${esc(check.title)}<br><code class="cid">${esc(check.id)}</code></td>`,
    `<td>${esc(CATEGORY_LABEL[check.category] ?? check.category)}</td>`,
    `<td>${esc(check.observed)}${evidenceHtml(check.evidence)}</td>`,
    '</tr>',
  ].join('');
}

const STYLE = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #14161a;
  --muted: #4a5058;
  --rule: #d5d9e0;
  --panel: #f5f6f8;
  --pass: #0b6a34;
  --fail: #a01722;
  --warn: #7a4a00;
  --na: #4a5058;
  --link: #0b4fa8;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14161a;
    --fg: #eceef2;
    --muted: #b3bac4;
    --rule: #333942;
    --panel: #1d2128;
    --pass: #5fd08a;
    --fail: #ff9aa2;
    --warn: #f0c070;
    --na: #b3bac4;
    --link: #8ab6ff;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0 auto;
  padding: 2rem 1.25rem 5rem;
  max-width: 62rem;
  background: var(--bg);
  color: var(--fg);
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 1rem;
  line-height: 1.55;
}
code, .tile-value { font-family: ui-monospace, monospace; }
a { color: var(--link); }
h1 { font-size: 1.75rem; line-height: 1.25; margin: 0 0 .5rem; }
h2 { font-size: 1.25rem; margin: 2.5rem 0 .75rem; }
h3 { font-size: 1.05rem; margin: 0 0 .35rem; }
p { margin: .4rem 0; }
.lede { color: var(--muted); margin-bottom: 1.5rem; }
dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; margin: 1rem 0 0; }
dl.meta dt { color: var(--muted); }
dl.meta dd { margin: 0; }
.tiles { display: flex; flex-wrap: wrap; gap: .75rem; list-style: none; padding: 0; margin: 0; }
.tile {
  flex: 1 1 9rem;
  border: 1px solid var(--rule);
  border-left: .35rem solid var(--na);
  border-radius: .4rem;
  background: var(--panel);
  padding: .75rem .9rem;
}
.tile p { margin: 0; }
.tile-label { color: var(--muted); font-size: .85rem; }
.tile-value { font-size: 1.9rem; line-height: 1.2; }
.tile-of { font-size: .9rem; color: var(--muted); }
.tile-status { font-size: .9rem; font-weight: 600; }
.tile-sample { color: var(--muted); font-size: .8rem; }
.tile.status-pass { border-left-color: var(--pass); }
.tile.status-pass .tile-status { color: var(--pass); }
.tile.status-fail { border-left-color: var(--fail); }
.tile.status-fail .tile-status { color: var(--fail); }
.tile.status-error { border-left-color: var(--warn); }
.tile.status-error .tile-status { color: var(--warn); }
table { border-collapse: collapse; width: 100%; margin: .5rem 0; }
caption { text-align: left; color: var(--muted); padding-bottom: .4rem; }
th, td { border-bottom: 1px solid var(--rule); padding: .45rem .6rem; text-align: left; vertical-align: top; }
th { font-size: .85rem; text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
td.num, th.num { text-align: right; font-family: ui-monospace, monospace; }
.pill { font-size: .8rem; font-weight: 600; white-space: nowrap; }
.pill.status-pass { color: var(--pass); }
.pill.status-fail { color: var(--fail); }
.pill.status-error { color: var(--warn); }
.pill.status-not-applicable { color: var(--na); }
ol.fixes { list-style: none; counter-reset: none; padding: 0; margin: 0; }
li.fix { border: 1px solid var(--rule); border-radius: .4rem; padding: .9rem 1rem; margin: 0 0 .9rem; }
.fix-n { color: var(--muted); }
.fix-meta { font-size: .85rem; color: var(--muted); margin-bottom: .5rem; }
.sev { font-weight: 600; }
.sev-high { color: var(--fail); }
.sev-medium { color: var(--warn); }
.sev-low { color: var(--muted); }
.cid { color: var(--muted); font-size: .85em; }
details.evidence { margin: .6rem 0 0; }
details.evidence summary { cursor: pointer; color: var(--link); font-size: .9rem; }
details.evidence summary:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
ul.ev-list { list-style: none; padding: 0; margin: .5rem 0 0; }
ul.ev-list > li { border-left: 2px solid var(--rule); padding: .1rem 0 .1rem .75rem; margin: 0 0 .6rem; }
ul.ev-headers { list-style: none; padding: 0; margin: .2rem 0; font-size: .9rem; }
.ev-status { color: var(--muted); }
.ev-note { font-size: .9rem; }
.ev-excerpt { border-left: 2px solid var(--rule); margin: .3rem 0; padding-left: .6rem; color: var(--muted); font-size: .9rem; }
.ev-excerpt p { margin: 0; }
code { word-break: break-word; }
footer { margin-top: 3rem; padding-top: 1rem; border-top: 1px solid var(--rule); color: var(--muted); font-size: .85rem; }
@media (max-width: 34rem) {
  body { padding: 1.25rem .9rem 3rem; }
  dl.meta { grid-template-columns: 1fr; }
  dl.meta dd { margin-bottom: .4rem; }
}
`;

export function renderHtmlReport(audit: AuditResult): string {
  const host = new URL(audit.target.origin).host;
  const fixes = rankedFixes(audit.checks);
  const measured = audit.checks.filter(
    (c): c is CheckResult & { metric: CheckMetric } => c.metric !== undefined,
  );

  const cost =
    `${audit.requests} HTTP request(s)` +
    (audit.browserPages === undefined
      ? ''
      : ` and ${audit.browserPages} page(s) rendered in a browser, whose own requests are not counted here`) +
    ` in ${(audit.durationMs / 1000).toFixed(1)}s`;

  const out: string[] = [];
  out.push('<!doctype html>');
  out.push('<html lang="en">');
  out.push('<head>');
  out.push('<meta charset="utf-8">');
  out.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  out.push(`<title>Agent-readiness audit: ${esc(host)}</title>`);
  out.push(`<style>${STYLE}</style>`);
  out.push('</head>');
  out.push('<body>');

  out.push('<header>');
  out.push(`<h1>Agent-readiness audit: ${esc(host)}</h1>`);
  out.push(
    `<p class="lede">What an AI agent gets when it comes to this site, checked by ${esc(audit.tool.name)}.</p>`,
  );
  out.push('<dl class="meta">');
  out.push(`<dt>Target</dt><dd>${urlHtml(audit.target.origin)} (given as <code>${esc(audit.target.input)}</code>)</dd>`);
  out.push(`<dt>Run</dt><dd>${esc(utcStamp(audit.startedAt))}</dd>`);
  out.push(
    `<dt>Tool</dt><dd>${esc(audit.tool.name)} ${esc(audit.tool.version)}, result schema v${esc(String(audit.schemaVersion))}</dd>`,
  );
  if (audit.tool.userAgent) {
    out.push(`<dt>Sent as</dt><dd><code>${esc(audit.tool.userAgent)}</code></dd>`);
  }
  out.push(`<dt>Cost</dt><dd>${esc(cost)}</dd>`);
  out.push('</dl>');
  out.push('</header>');

  out.push('<main>');

  if (measured.length > 0) {
    out.push('<section aria-labelledby="measured">');
    out.push('<h2 id="measured">The numbers</h2>');
    out.push(
      '<p class="lede">Each number comes from the same runs the checks below were decided on. A Lighthouse number is the worst result across the pages that were rendered; a first-read number is the content share of one page\'s first 8,000 characters, read as text.</p>',
    );
    out.push('<ul class="tiles">');
    for (const check of measured) out.push(metricTile(check, check.metric));
    out.push('</ul>');
    out.push('</section>');
  }

  out.push('<section aria-labelledby="counts">');
  out.push('<h2 id="counts">Checks passed</h2>');
  out.push('<table>');
  out.push(
    '<caption>Per-category counts.</caption>',
  );
  out.push(
    '<thead><tr><th scope="col">Category</th><th scope="col" class="num">Checked</th><th scope="col" class="num">Passed</th><th scope="col" class="num">Not applicable</th><th scope="col" class="num">Not judged</th></tr></thead>',
  );
  out.push('<tbody>');
  for (const row of audit.categories) {
    out.push(
      `<tr><th scope="row">${esc(CATEGORY_LABEL[row.category] ?? row.category)}</th>` +
        `<td class="num">${row.applicable}</td><td class="num">${row.passed}</td>` +
        `<td class="num">${row.notApplicable}</td><td class="num">${row.errors}</td></tr>`,
    );
  }
  out.push('</tbody></table>');
  if (audit.decisionClasses) {
    const counts = audit.decisionClasses;
    out.push('<table>');
    out.push(
      '<caption>Findings by decision class: how settled the subject of each failing check is, ' +
        'which is a property of the check and not of this site. A separate axis from severity.</caption>',
    );
    out.push(
      '<thead><tr><th scope="col">Decision class</th><th scope="col" class="num">Findings</th></tr></thead>',
    );
    out.push('<tbody>');
    for (const cls of DECISION_CLASSES) {
      out.push(
        `<tr><th scope="row">${esc(DECISION_CLASS_LABEL[cls] ?? cls)}</th>` +
          `<td class="num">${counts[cls] ?? 0}</td></tr>`,
      );
    }
    out.push('</tbody></table>');
  }
  out.push('</section>');

  out.push('<section aria-labelledby="fixes">');
  out.push('<h2 id="fixes">Fixes, most important first</h2>');
  if (fixes.length === 0) {
    const errored = audit.checks.filter((c) => c.status === 'error').length;
    out.push(
      errored === 0
        ? '<p>Nothing failed. Every applicable check passed.</p>'
        : `<p>Nothing failed. ${errored} ${errored === 1 ? 'check' : 'checks'} could not be judged.</p>`,
    );
  } else {
    out.push('<ol class="fixes">');
    fixes.forEach((check, i) => out.push(fixHtml(check, i)));
    out.push('</ol>');
  }
  out.push('</section>');

  out.push('<section aria-labelledby="all-checks">');
  out.push('<h2 id="all-checks">Every check</h2>');
  out.push('<table>');
  out.push('<caption>All checks the run made, in the order they were run, whatever the verdict.</caption>');
  out.push(
    '<thead><tr><th scope="col">Status</th><th scope="col">Check</th><th scope="col">Category</th><th scope="col">What was observed</th></tr></thead>',
  );
  out.push('<tbody>');
  for (const check of audit.checks) out.push(checkRowHtml(check));
  out.push('</tbody></table>');
  out.push('</section>');

  if (audit.notes.length > 0) {
    out.push('<section aria-labelledby="notes">');
    out.push('<h2 id="notes">Notes on the run</h2>');
    out.push('<ul>');
    for (const note of audit.notes) out.push(`<li>${esc(note)}</li>`);
    out.push('</ul>');
    out.push('</section>');
  }

  out.push('</main>');
  out.push(
    `<footer><p>Generated by ${esc(audit.tool.name)} ${esc(audit.tool.version)} at ${esc(utcStamp(audit.finishedAt))}.</p></footer>`,
  );
  out.push('</body>');
  out.push('</html>');

  return out.join('\n');
}
