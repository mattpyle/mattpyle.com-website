import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc, href, renderHtmlReport } from '../../src/lib/agent-audit/render-html.js';
import {
  countByCategory,
  type AuditResult,
  type CheckResult,
} from '../../src/lib/agent-audit/result.js';

const ESC = '\u001b';

function check(partial: Partial<CheckResult> & Pick<CheckResult, 'id'>): CheckResult {
  return {
    title: partial.id,
    category: 'discovery',
    severity: 'medium',
    status: 'pass',
    observed: 'observed something',
    evidence: [],
    ...partial,
  };
}

function fixture(checks: CheckResult[], extra: Partial<AuditResult> = {}): AuditResult {
  return {
    schemaVersion: 2,
    tool: { name: 'steward-audit', version: '0.2.0' },
    target: { input: 'example.com', origin: 'https://example.com' },
    startedAt: '2026-08-11T19:00:00.000Z',
    finishedAt: '2026-08-11T19:00:04.000Z',
    durationMs: 4000,
    requests: 11,
    categories: countByCategory(checks),
    checks,
    notes: [],
    ...extra,
  };
}

function hostile(): AuditResult {
  const payload = '<script>alert(1)</script>';
  return fixture(
    [
      check({
        id: `id"><b>${ESC}[31m`,
        title: `A title ${payload}`,
        status: 'fail',
        severity: 'high',
        observed: `the page calls itself "${payload}" & more`,
        fix: `Remove the <img src=x onerror=alert(1)> from the page`,
        evidence: [
          {
            url: 'https://example.com/"><script>alert(1)</script>',
            status: 200,
            headers: { 'content-type': `text/html"><b>${payload}` },
            note: `a note ${payload}`,
            excerpt: `<!doctype html><script>alert(1)</script>`,
          },
          { url: 'javascript:alert(1)', note: 'not a link' },
        ],
      }),
    ],
    {
      target: { input: `example.com"><script>`, origin: 'https://example.com' },
      tool: { name: 'steward audit-url<script>', version: '0.2.0"' },
      notes: [`a run note ${payload}`],
    },
  );
}

test('the report leads with the target, the run, the tool and the cost', () => {
  const html = renderHtmlReport(
    fixture([check({ id: 'llms-txt' })], { browserPages: 3, requests: 14, durationMs: 30000 }),
  );
  assert.match(html, /<title>Agent-readiness audit: example\.com<\/title>/);
  assert.match(html, /<h1>Agent-readiness audit: example\.com<\/h1>/);
  assert.match(html, /<dt>Run<\/dt><dd>2026-08-11 19:00 UTC<\/dd>/);
  assert.match(html, /result schema v2/);
  assert.match(html, /14 HTTP request\(s\) and 3 page\(s\) rendered in a browser/);
  assert.match(html, /in 30\.0s/);
  assert.ok(!/Sent as/.test(html));
});

test('the header carries the User-Agent the audit was sent under, when the document has one', () => {
  const base = fixture([check({ id: 'llms-txt' })]);
  const html = renderHtmlReport({
    ...base,
    tool: { ...base.tool, userAgent: 'steward-audit/0.2.0 (+https://www.mattpyle.com/steward)' },
  });
  assert.match(
    html,
    /<dt>Sent as<\/dt><dd><code>steward-audit\/0\.2\.0 \(\+https:\/\/www\.mattpyle\.com\/steward\)<\/code><\/dd>/,
  );
});

test('the headline is the measured numbers, each with the sample it covers', () => {
  const html = renderHtmlReport(
    fixture([
      check({
        id: 'lighthouse-performance',
        category: 'rendered-experience',
        status: 'fail',
        metric: { label: 'Performance', value: 62, unit: 'score', pages: 3 },
      }),
      check({
        id: 'axe-violations',
        category: 'rendered-experience',
        status: 'pass',
        metric: { label: 'axe violations', value: 0, unit: 'count', pages: 3 },
      }),
      check({
        id: 'lighthouse-agentic-browsing',
        category: 'rendered-experience',
        status: 'fail',
        metric: { label: 'Agentic browsing', value: 3, unit: 'ratio', outOf: 4, pages: 3 },
      }),
    ]),
  );
  assert.match(html, /<p class="tile-value">3<span class="tile-of">\/4<\/span><\/p>/);
  assert.match(html, /<p class="tile-label">Performance<\/p>/);
  assert.match(html, /<p class="tile-value">62<span class="tile-of"> \/ 100<\/span><\/p>/);
  assert.match(html, /<p class="tile-value">0<\/p>/);
  assert.match(html, /over 3 rendered pages/);
  assert.match(html, /class="tile status-fail"/);
  assert.match(html, /class="tile status-pass"/);
});

test('a check that carries a number and still failed to reach a verdict gets an error tile', () => {
  const html = renderHtmlReport(
    fixture([
      check({
        id: 'lighthouse-best-practices',
        category: 'rendered-experience',
        status: 'error',
        metric: { label: 'Best practices', value: 88, unit: 'score', pages: 1 },
      }),
    ]),
  );
  assert.match(html, /<li class="tile status-error">/);
  assert.match(html, /<p class="tile-status">Not judged<\/p>/);
  assert.match(html, /over 1 rendered page</);
});

test('a fast-only run renders without a headline section rather than with an empty one', () => {
  const html = renderHtmlReport(fixture([check({ id: 'llms-txt' })]));
  assert.ok(!html.includes('The numbers'), 'a headline section was rendered with nothing to put in it');
  assert.ok(!html.includes('class="tiles"'));
});

test('the counts are per category, and no composite score is printed', () => {
  const html = renderHtmlReport(
    fixture([
      check({ id: 'robots-txt', category: 'crawlability', status: 'pass' }),
      check({ id: 'sitemap', category: 'crawlability', status: 'fail', fix: 'Publish a sitemap.' }),
      check({ id: 'agents-md', category: 'discovery', status: 'not-applicable' }),
    ]),
  );
  assert.match(html, /<th scope="col" class="num">Checked<\/th><th scope="col" class="num">Passed<\/th>/);
  assert.match(html, /<th scope="row">Crawlability<\/th><td class="num">2<\/td><td class="num">1<\/td>/);
  assert.ok(!/composite score/i.test(html), 'the report printed something calling itself a composite score');
});

test('failures are ranked worst first and carry their fix and evidence', () => {
  const html = renderHtmlReport(
    fixture([
      check({ id: 'content-signals', title: 'Content Signals declared', severity: 'low', status: 'fail', fix: 'Optional.' }),
      check({
        id: 'markdown-negotiation-home',
        title: 'The homepage serves markdown',
        severity: 'high',
        status: 'fail',
        fix: 'Serve the markdown variant.',
        evidence: [{ url: 'https://example.com/', status: 200, headers: { 'content-type': 'text/html' }, excerpt: 'hi' }],
      }),
    ]),
  );
  const high = html.indexOf('The homepage serves markdown');
  const low = html.indexOf('Content Signals declared');
  assert.ok(high > 0 && low > high, 'the low-severity failure was not ranked above the high one');
  assert.match(html, /<h3><span class="fix-n">1\.<\/span> The homepage serves markdown<\/h3>/);
  assert.match(html, /High severity/);
  assert.match(html, /<strong>Fix:<\/strong> Serve the markdown variant\./);
  assert.match(html, /<summary>Evidence \(1\)<\/summary>/);
  assert.match(html, /<a href="https:\/\/example\.com\/" rel="noreferrer nofollow noopener">/);
});

test('a clean audit says so instead of printing an empty fix list', () => {
  const html = renderHtmlReport(fixture([check({ id: 'llms-txt' })]));
  assert.match(html, /Nothing failed\. Every applicable check passed\./);
});

test('an audit with errored checks and no failures does not say every check passed', () => {
  const html = renderHtmlReport(
    fixture([check({ id: 'a', status: 'pass' }), check({ id: 'b', status: 'error' }), check({ id: 'c', status: 'error' })]),
  );
  assert.match(html, /Nothing failed\. 2 checks could not be judged\./);
  assert.doesNotMatch(html, /Every applicable check passed/);
  const one = renderHtmlReport(fixture([check({ id: 'b', status: 'error' })]));
  assert.match(one, /Nothing failed\. 1 check could not be judged\./);
});

test('every check is listed with a status word, not only a colour', () => {
  const checks = [
    check({ id: 'a', status: 'pass' }),
    check({ id: 'b', status: 'fail', fix: 'do the thing' }),
    check({ id: 'c', status: 'not-applicable' }),
    check({ id: 'd', status: 'error' }),
  ];
  const html = renderHtmlReport(fixture(checks));
  for (const c of checks) assert.match(html, new RegExp(`<code class="cid">${c.id}</code>`), c.id);
  for (const label of ['Pass', 'Fail', 'Not applicable', 'Not judged']) {
    assert.ok(html.includes(`>${label}</span>`), `no text carried the ${label} status`);
  }
});

test('run-level notes are rendered when there are any', () => {
  const result = fixture([check({ id: 'llms-txt' })]);
  result.notes = ['robots.txt disallows this auditor at the site root'];
  assert.match(renderHtmlReport(result), /Notes on the run/);
  result.notes = [];
  assert.ok(!/Notes on the run/.test(renderHtmlReport(result)));
});

test('a hostile result document produces no script element at all', () => {
  const html = renderHtmlReport(hostile());
  assert.ok(!/<script/i.test(html), 'a script element reached the report');
  assert.ok(!/onerror/i.test(html.replace(/&lt;img src=x onerror=alert\(1\)&gt;/g, '')), 'an event handler survived unescaped');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, 'the payload was not displayed as text');
});

test('site-supplied markup is displayed as text in every field the report renders', () => {
  const html = renderHtmlReport(hostile());
  for (const fragment of [
    'A title &lt;script&gt;',
    'calls itself &quot;',
    '&amp; more',
    'Remove the &lt;img src=x',
    'a note &lt;script&gt;',
    'text/html&quot;&gt;&lt;b&gt;',
    'a run note &lt;script&gt;',
    'example.com&quot;&gt;&lt;script&gt;',
    'steward audit-url&lt;script&gt;',
  ]) {
    assert.ok(html.includes(fragment), `not escaped into the document: ${fragment}`);
  }
});

test('nothing reaches an attribute unescaped, and a non-http URL is text rather than a link', () => {
  const html = renderHtmlReport(hostile());
  assert.ok(!/href="[^"]*<"/.test(html));
  assert.match(html, /href="https:\/\/example\.com\/%22%3E%3Cscript%3Ealert\(1\)%3C\/script%3E"/);
  assert.ok(!html.includes('href="javascript:'), 'a javascript: URL was rendered as a link');
  assert.match(html, /<code>javascript:alert\(1\)<\/code>/);
});

test('control characters are stripped as well as escaped', () => {
  const html = renderHtmlReport(hostile());
  assert.ok(!html.includes(ESC), 'an ESC reached the rendered report');
});

test('the report requests nothing from the network', () => {
  const html = renderHtmlReport(hostile());
  const tags = html.match(/<[a-z!/][^>]*>/gi) ?? [];
  const fetching = /^<(script|link|img|iframe|object|embed|video|audio|source|track|input)\b/i;
  for (const tag of tags) {
    assert.ok(!fetching.test(tag), `the report carries a fetching element: ${tag}`);
    assert.ok(!/\ssrc=|\ssrcset=|\sbackground=|\sposter=/i.test(tag), `a tag can fetch: ${tag}`);
  }
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
  assert.ok(style.length > 0, 'no inline stylesheet was found');
  assert.ok(!/url\(|@import|@font-face/i.test(style), 'the stylesheet reaches off the page');
  assert.match(html, /<a href="https:\/\/example\.com\/"/);
});

test('the document is a well-formed page a browser will not quirks-mode', () => {
  const html = renderHtmlReport(fixture([check({ id: 'llms-txt' })]));
  assert.ok(html.startsWith('<!doctype html>'));
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport"/);
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
  const firstH3 = html.indexOf('<h3');
  const firstH2 = html.indexOf('<h2');
  assert.ok(firstH2 > 0 && (firstH3 === -1 || firstH3 > firstH2), 'an h3 appeared before any h2');
});

test('a status or severity from a newer document renders as itself, not as "undefined"', () => {
  const html = renderHtmlReport(
    fixture([
      check({
        id: 'future-check',
        status: 'inconclusive' as CheckResult['status'],
        severity: 'critical' as CheckResult['severity'],
        observed: 'from a newer tool',
      }),
    ]),
  );
  assert.ok(!html.includes('undefined'), 'the report printed the word undefined');
  assert.match(html, />inconclusive<\/span>/);
});

test('an unknown status or severity cannot write its own class attribute', () => {
  const html = renderHtmlReport(
    fixture([
      check({
        id: 'hostile-status',
        status: 'pass" onmouseover="alert(1)' as CheckResult['status'],
        metric: { label: 'Performance', value: 62, unit: 'score', pages: 3 },
      }),
      check({
        id: 'hostile-severity',
        status: 'fail',
        severity: 'high" onmouseover="alert(2)' as CheckResult['severity'],
        fix: 'do the thing',
      }),
    ]),
  );
  assert.ok(!html.includes('onmouseover="alert'), 'a status or severity escaped its class attribute');
  assert.match(html, /class="pill status-unknown"/);
  assert.match(html, /class="tile status-unknown"/);
  assert.match(html, /class="sev sev-unknown"/);
  assert.match(html, /high&quot; onmouseover=&quot;alert\(2\) severity/);
});

test('a timestamp the document cannot parse is shown rather than dropped', () => {
  const html = renderHtmlReport(fixture([check({ id: 'a' })], { startedAt: 'some time on Tuesday' }));
  assert.match(html, /<dt>Run<\/dt><dd>some time on Tuesday<\/dd>/);
});

test('esc covers the five metacharacters and leaves real text alone', () => {
  assert.equal(esc(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.equal(esc('plain — text, ünicode, 日本語'), 'plain — text, ünicode, 日本語');
  assert.equal(esc(`a${ESC}[31mb`), 'a[31mb');
});

test('href passes http and https, and refuses everything else', () => {
  assert.equal(href('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(href('http://example.com/'), 'http://example.com/');
  assert.equal(href('javascript:alert(1)'), null);
  assert.equal(href('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(href('file:///C:/secrets.txt'), null);
  assert.equal(href('not a url'), null);
});
