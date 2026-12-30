import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BAR_CEILING_PERCENT,
  CHART_HOURS,
  SIGNER_HOST_NOTES,
  buildActivity,
  clientKind,
  hourlySeries,
  lastHourRows,
  verificationLabel,
} from '../src/lib/activity-summary.mjs';
import { CHART_SERIES, FAILED_FORM_LABELS, buildActivityView } from '../src/lib/activity-view.mjs';
import { computeChartGeometry, formatUnnamedClients } from '../src/lib/activity-layout.mjs';
import { epochHour, flattenTraffic } from '../src/lib/agent-traffic.mjs';
import { OTHER_SIGNER_HOST } from '../src/lib/agent-hits.mjs';

const NOW = new Date('2026-08-22T06:20:00.000Z');
const NOW_HOUR = epochHour(NOW);

/**
 * @param {number} hoursAgo
 * @param {string} family
 * @param {string} path
 * @param {number} count
 */
function row(hoursAgo, family, path, count, event = 'surface') {
  return { hour: NOW_HOUR - hoursAgo, event, family, path, count };
}

test('the chart is always 24 buckets, oldest first, ending with the hour in progress', () => {
  const series = hourlySeries([row(0, 'curl', '/llms.txt', 3)], NOW);
  assert.equal(series.length, CHART_HOURS);
  assert.equal(series[0].bucket, NOW_HOUR - (CHART_HOURS - 1));
  assert.equal(series.at(-1).bucket, NOW_HOUR);
  assert.equal(series.at(-1).utcHour, 6);
});

test('an hour with nothing in it draws no bar at all', () => {
  const series = hourlySeries([row(0, 'curl', '/llms.txt', 9)], NOW);
  assert.equal(series.at(-1).percent, BAR_CEILING_PERCENT);
  assert.equal(series.at(-2).count, 0);
  assert.equal(series.at(-2).percent, 0);
});

test('a single request still draws a visible bar beside a tall one', () => {
  const series = hourlySeries([row(0, 'curl', '/a', 400), row(1, 'curl', '/b', 1)], NOW);
  assert.equal(series.at(-1).percent, BAR_CEILING_PERCENT);
  assert.ok(series.at(-2).percent >= 4, 'a counted hour must not round to nothing');
});

test('ticks are printed every six hours and nowhere else', () => {
  const series = hourlySeries([], NOW);
  for (const hour of series) {
    assert.equal(hour.tick, hour.utcHour % 6 === 0 ? String(hour.utcHour).padStart(2, '0') : '');
  }
  assert.equal(series.filter((hour) => hour.tick).length, 4);
});

test('a rolled-up month row is in no bucket and never reaches the chart', () => {
  const series = hourlySeries([{ hour: null, event: 'surface', family: 'curl', path: '/x', count: 99 }], NOW);
  assert.deepEqual(new Set(series.map((hour) => hour.count)), new Set([0]));
});

test('the last-hour rows sum to the newest bar of the chart', () => {
  const rows = [
    row(0, 'claudebot', '/llms.txt', 3),
    row(0, 'browser', '/', 2),
    row(0, 'claudebot', '/llms.txt', 1),
    row(1, 'gptbot', '/llms.txt', 40),
  ];
  const series = hourlySeries(rows, NOW);
  const lastHour = lastHourRows(rows, NOW);

  assert.equal(lastHour.total, series.at(-1).count);
  assert.equal(
    lastHour.rows.reduce((total, entry) => total + entry.count, 0),
    series.at(-1).count
  );
});

test('the last hour groups by client AND path, newest-largest first', () => {
  const rows = [
    row(0, 'claudebot', '/llms.txt', 3),
    row(0, 'claudebot', '/agents.md', 1),
    row(0, 'claudebot', '/llms.txt', 1),
  ];
  const { rows: grouped } = lastHourRows(rows, NOW);
  assert.deepEqual(
    grouped.map((entry) => [entry.family, entry.path, entry.count]),
    [
      ['claudebot', '/llms.txt', 4],
      ['claudebot', '/agents.md', 1],
    ]
  );
});

test('a client is a browser, a named client or unknown', () => {
  for (const name of ['claudebot', 'curl', 'signer.example', 'steward-audit']) assert.equal(clientKind(name), 'named', name);
  assert.equal(clientKind('browser'), 'browser');
  for (const name of ['other', 'none', 'other-bot']) assert.equal(clientKind(name), 'unknown', name);
});

test('buildActivity hands every band its numbers from one read', () => {
  const rows = [
    row(0, 'claudebot', '/llms.txt', 3),
    row(5, 'curl', '/robots.txt', 8),
    row(200, 'browser', '/', 4),
    row(9, 'claude-user', '/about', 2, 'markdown'),
  ];
  const activity = buildActivity(rows, NOW);

  assert.equal(activity.counted, true);
  assert.equal(activity.totals.total, 17);
  assert.equal(activity.totals.day, 13, 'the 200-hour-old row is outside the 24-hour window');
  assert.equal(activity.hours.length, CHART_HOURS);
  assert.equal(activity.lastHour.total, 3);
  assert.equal(activity.lastCountedHour, NOW_HOUR);

  assert.deepEqual(activity.pages.rows.map((entry) => entry.path), ['/about']);
  assert.equal(activity.surfaces.rows.some((entry) => entry.path === '/about'), false);

  for (const entry of activity.clients.rows) {
    assert.equal(entry.kind, clientKind(entry.family));
  }
});

test('an empty store is counted: false rather than a thrown render', () => {
  const activity = buildActivity([], NOW);
  assert.equal(activity.counted, false);
  assert.equal(activity.lastCountedHour, null);
  assert.equal(activity.lastHour.total, 0);
  assert.deepEqual(activity.lastHour.rows, []);
});

test('the client rows carry a verification state and the page prints it in words', () => {
  const rows = [
    { ...row(1, 'googlebot', '/robots.txt', 4), verification: 'signed' },
    { ...row(2, 'googlebot', '/robots.txt', 1), verification: 'self-reported' },
    { ...row(3, 'browser', '/llms.txt', 2), verification: '' },
  ];
  const activity = buildActivity(rows, NOW);
  assert.deepEqual(
    activity.clients.rows.map((entry) => [entry.family, verificationLabel(entry.verification)]),
    [
      ['googlebot', verificationLabel('signed')],
      ['browser', ''],
      ['googlebot', verificationLabel('self-reported')],
    ]
  );
  assert.equal(
    new Set(['signed', 'self-reported'].map(verificationLabel)).size,
    2,
    'each verified state prints its own label',
  );
  assert.ok(['signed', 'self-reported'].every((state) => verificationLabel(state) !== ''));
  assert.deepEqual(
    activity.verification.map(({ state, total }) => [state, total]),
    [
      ['signed', 4],
      ['self-reported', 1],
    ]
  );
  assert.equal(verificationLabel('trust-me'), '');
  assert.equal(verificationLabel(undefined), '');
});

test('the Signers table is built from its own row list and is empty without one', () => {
  const traffic = [{ ...row(1, 'curl', '/llms.txt', 3), verification: 'signed' }];
  const signers = [
    { hour: NOW_HOUR - 1, host: 'signer.example', count: 3 },
    { hour: NOW_HOUR - 200, host: 'signer.example', count: 2 },
    { hour: NOW_HOUR - 2, host: OTHER_SIGNER_HOST, count: 1 },
  ];
  const activity = buildActivity(traffic, NOW, { signers });
  assert.deepEqual(
    activity.signers.rows.map(({ host, week, month }) => [host, week, month]),
    [
      ['signer.example', 3, 5],
      [OTHER_SIGNER_HOST, 1, 1],
    ]
  );
  assert.equal(activity.totals.total, 3);
  assert.equal(activity.signers.omitted, 0);

  assert.deepEqual(buildActivity(traffic, NOW).signers, { rows: [], omitted: 0 });

  assert.ok(SIGNER_HOST_NOTES[OTHER_SIGNER_HOST]);
});

test('buildActivityView builds 24h, 7d, and 30d buckets and separates self-audits', () => {
  const traffic = [
    { ...row(1, 'curl', '/llms.txt', 4, 'surface'), verification: 'self-reported' },
    { ...row(2, 'steward-audit', '/llms.txt', 6, 'surface'), verification: 'signed' },
    { ...row(3, 'gptbot', '/writing/accessibility-and-ai', 2, 'page'), verification: 'signed' },
    { ...row(4, 'curl', '/about', 1, 'markdown'), verification: 'signed' },
    { ...row(5, 'curl', '/mcp', 3, 'surface'), verification: 'self-reported' },
    { ...row(200, 'curl', '/llms.txt', 5, 'surface'), verification: 'self-reported' },
    { ...row(500, 'gptbot', '/about', 4, 'page'), verification: 'signed' },
  ];
  const mcp = [
    { hour: NOW_HOUR - 2, kind: 'method', method: 'tools/call', count: 2 },
    { hour: NOW_HOUR - 2, kind: 'method', method: 'tools/call', count: 1, self: /** @type {true} */ (true) },
  ];
  const a2a = [
    { hour: NOW_HOUR - 2, kind: 'tier', value: 'fast', count: 2 },
    { hour: NOW_HOUR - 2, kind: 'tier', value: 'fast', count: 1, self: /** @type {true} */ (true) },
  ];
  const signers = [{ hour: NOW_HOUR - 1, host: 'signer.example', count: 3 }];
  const unverified = [{ hour: NOW_HOUR - 3, host: 'other-host', form: 'string', count: 2 }];

  const view = buildActivityView(traffic, NOW, { signers, mcp, a2a, unverified });
  assert.equal(view.counted, true);
  assert.equal(view.windows['24h'].external.buckets.length, 24);
  assert.equal(view.windows['7d'].external.buckets.length, 8);
  assert.equal(view.windows['30d'].external.buckets.length, 31);
  assert.equal(view.windows['7d'].external.buckets.at(-1).fullLabel, '2026-08-22 (00:00 to 06:00 UTC)');
  const lateDay = new Date('2026-08-22T23:20:00.000Z');
  const lateView = buildActivityView(traffic, lateDay, { signers, mcp, a2a, unverified });
  assert.equal(lateView.windows['7d'].external.buckets.length, 7);
  assert.equal(lateView.windows['7d'].external.buckets.at(-1).fullLabel, '2026-08-22');

  const bucketSum7d = view.windows['7d'].external.buckets.reduce(
    (sum, b) => sum + b.disc + b.md + b.rpc + b.html,
    0,
  );
  assert.equal(bucketSum7d, view.windows['7d'].external.headline.requests);
  assert.equal('recentHours' in view.windows['7d'].external, false);
  assert.equal('recentHours' in view.windows['30d'].all, false);
  assert.ok(Array.isArray(view.recentHours.external));
  assert.ok(Array.isArray(view.recentHours.all));
  const failHour = view.recentHours.external.find((h) => h.failedTotal > 0);
  assert.ok(failHour);
  assert.equal(failHour.failedTotal, 2);
  assert.equal(failHour.total, 2);
  const unvNode = view.windows['7d'].external.flow.nodes.find((n) => n.id === 'Unverified');
  assert.equal(unvNode, undefined);

  assert.equal(view.windows['7d'].stewardDelta, 6);
  assert.equal(view.windows['7d'].external.headline.requests, 10);
  assert.equal(view.windows['7d'].external.headline.compareLabel, 'prior 7d');
  assert.equal(view.windows['7d'].external.headline.prevRequestsPct, 100);
  assert.equal(view.windows['30d'].external.headline.compareLabel, 'prior 30d');
  assert.equal(view.windows['30d'].external.headline.prevRequestsPct, null);
  assert.equal(view.windows['7d'].all.headline.requests, 16);

  const toolsCall7d = view.windows['7d'].external.mcp.methods.find((m) => m.method === 'tools/call');
  assert.equal(toolsCall7d.count, 2);
  assert.equal('total30' in toolsCall7d, false);
  assert.equal(view.windows['7d'].all.mcp.methods.find((m) => m.method === 'tools/call').count, 3);
  assert.deepEqual(Object.keys(view.windows['7d'].external.a2a.tiers), ['fast', 'deep']);
  assert.equal(view.windows['7d'].external.a2a.tiers.fast, 2);
  assert.equal(view.windows['7d'].all.a2a.tiers.fast, 3);
  assert.ok(view.windows['7d'].external.a2a.skills.every((s) => !('total30' in s)));

  const failed7d = view.windows['7d'].external.failedSigners;
  assert.equal(failed7d.total, 2);
  assert.equal(failed7d.rows[0].form, 'string');
  assert.equal(failed7d.rows[0].formLabel, 'bare URL string');
  assert.equal(FAILED_FORM_LABELS.member, 'dictionary URL');
  assert.equal(FAILED_FORM_LABELS.unparsed, 'unreadable header');
  assert.equal(Object.keys(FAILED_FORM_LABELS).length, 7);
  assert.equal(failHour.rows.find((r) => r.event === 'failed-sig').ver, 'bare URL string');
  assert.match(failed7d.rows[0].lastIso, /^\d{4}-\d{2}-\d{2} \d{2}:00$/);

  const curlRows7d = view.windows['7d'].external.clients.filter((c) => c.name === 'curl');
  assert.equal(curlRows7d.length, 1);
  assert.equal(curlRows7d[0].count, 8);
  assert.equal(curlRows7d[0].ver, 'mixed (13% signed)');
  assert.equal(curlRows7d[0].signed, false);
  assert.equal(curlRows7d[0].sharePct, 80);
  assert.equal('d7' in curlRows7d[0], false);
  assert.equal('d30' in curlRows7d[0], false);

  const gptbot7d = view.windows['7d'].external.clients.find((c) => c.name === 'gptbot');
  assert.equal(gptbot7d.ver, 'signed');
  assert.equal(gptbot7d.signed, true);

  const curl30d = view.windows['30d'].external.clients.find((c) => c.name === 'curl');
  assert.equal(curl30d.count, 13);
  assert.equal(curl30d.ver, 'mixed (8% signed)');

  const llms7d = view.windows['7d'].external.surfaces.find((s) => s.id === 'llms');
  assert.equal(llms7d.compareLabel, 'prior 7d');
  assert.equal(llms7d.prevCountPct, -20);
  assert.ok(typeof llms7d.prevShareDiff === 'number');
  assert.equal('notable' in llms7d, false);
  assert.deepEqual(llms7d.notablePaths, [{ path: '/llms.txt', count: 4 }]);
  assert.equal(llms7d.morePathsCount, 0);

  const llms30d = view.windows['30d'].external.surfaces.find((s) => s.id === 'llms');
  assert.equal(llms30d.compareLabel, 'prior 30d');
  assert.equal(llms30d.prevCountPct, null);
  assert.equal(llms30d.prevShareDiff, null);

  const fullView = buildActivityView(
    [...traffic, { ...row(1430, 'gptbot', '/about', 2, 'page'), verification: 'signed' }],
    NOW,
    { signers, mcp, a2a, unverified },
  );
  assert.equal(fullView.windows['30d'].external.headline.prevRequestsPct, 850);
  const fullLlms30d = fullView.windows['30d'].external.surfaces.find((s) => s.id === 'llms');
  assert.equal(fullLlms30d.compareLabel, 'prior 30d');
  assert.ok(typeof fullLlms30d.prevShareDiff === 'number');
  const fullBotHtml30d = fullView.windows['30d'].external.surfaces.find((s) => s.id === 'bothtml');
  assert.equal(fullBotHtml30d.prevCountPct, 200);
});

test('buildActivityView counts steward-audit and argus as self-audits', () => {
  const view = buildActivityView(
    [
      { ...row(1, 'curl', '/llms.txt', 4, 'surface'), verification: 'self-reported' },
      { ...row(1, 'steward-audit', '/llms.txt', 6, 'surface'), verification: 'signed' },
      { ...row(1, 'argus', '/llms.txt', 3, 'surface'), verification: 'signed' },
    ],
    NOW,
  );
  const { stewardDelta, external, all } = view.windows['7d'];

  assert.equal(stewardDelta, 9);
  assert.deepEqual(external.clients.map((c) => c.name), ['curl']);
  assert.deepEqual(all.clients.map((c) => c.name), ['steward-audit', 'curl', 'argus']);
  assert.deepEqual(view.recentHours.external.flatMap((h) => h.rows.map((r) => r.client)), ['curl']);
  assert.equal(external.flow.nodes.some((n) => n.id === 'Self-audits'), false);
  assert.equal(all.flow.tableRows.find((r) => r.caller === 'Self-audits')?.count, 9);
});

test('buildActivityView caps notablePaths at 5 with morePathsCount and keeps full failed/MCP lists', () => {
  const manyPaths = Array.from({ length: 6 }, (_, i) => ({
    ...row(1, 'curl', `/p-${i}`, 10 - i, 'page'),
    verification: 'self-reported',
  }));
  const manyFailed = Array.from({ length: 12 }, (_, i) => ({
    hour: NOW_HOUR - 1,
    host: `f-${i}.example`,
    form: 'string',
    count: 20 - i,
  }));
  const manyMcpClients = Array.from({ length: 8 }, (_, i) => ({
    hour: NOW_HOUR - 1,
    kind: 'client',
    name: `client-${i}`,
    protocolVersion: '2025-06-18',
    count: 10 - i,
  }));

  const view = buildActivityView(manyPaths, NOW, {
    unverified: manyFailed,
    mcp: manyMcpClients,
  });
  const botHtml = view.windows['7d'].external.surfaces.find((s) => s.id === 'bothtml');
  assert.equal(botHtml.notablePaths.length, 5);
  assert.equal(botHtml.morePathsCount, 1);
  assert.equal(view.windows['7d'].external.failedSigners.rows.length, 12);
  assert.equal(view.windows['7d'].external.mcp.clients.length, 8);
});

test('buildActivityView groups browsers separately, keeps Unverified neutral, and never double-counts failed signatures', () => {
  const traffic = [
    { ...row(1, 'browser', '/llms.txt', 3, 'surface'), verification: '' },
    { ...row(1, 'gptbot', '/robots.txt', 1, 'surface'), verification: 'signed' },
  ];
  const unverified = [{ hour: NOW_HOUR - 1, host: 'other-host', form: 'string', count: 2 }];

  const view = buildActivityView(traffic, NOW, { unverified });
  const v7 = view.windows['7d'].external;
  const browsersNode = v7.flow.nodes.find((n) => n.id === 'Browsers');
  assert.ok(browsersNode, 'browser family must map to Browsers caller group');
  assert.equal(v7.flow.tableRows.find((r) => r.caller === 'Browsers')?.count, 3);
  const unvNode = v7.flow.nodes.find((n) => n.id === 'Unverified');
  assert.equal(unvNode?.tone, 'c4', 'Unverified must use neutral slate tone, not fail red');

  const lastBucket = v7.buckets.at(-1);
  assert.equal(lastBucket.disc, 4);
  assert.equal('fail' in lastBucket, false, 'failed signatures must not be plotted on the request chart');
  assert.equal(v7.peak, 4, 'peak must count requests only');

  const hourBucket = view.recentHours.external[0];
  assert.equal(hourBucket.total, 4, 'recentHours total must exclude failed signature rows');
  assert.equal(hourBucket.failedTotal, 2, 'recentHours failedTotal must track failed signatures separately');
});

test('CHART_SERIES holds the four request surfaces without failed signatures', () => {
  assert.deepEqual(CHART_SERIES.map((s) => s.key), ['disc', 'md', 'rpc', 'html']);
});

test('buildActivityView separates unnamed clients, merges MCP clients by name, and adds chart rect idx', () => {
  const traffic = [
    { ...row(1, 'claude-user', '/llms.txt', 4, 'surface'), verification: 'self-reported' },
    { ...row(1, 'other-bot', '/robots.txt', 5, 'surface'), verification: 'self-reported' },
    { ...row(1, 'other', '/robots.txt', 1, 'surface'), verification: '' },
  ];
  const mcp = [
    { hour: NOW_HOUR - 1, kind: 'client', name: 'argus-probe', protocolVersion: '2025-06-18', count: 3 },
    { hour: NOW_HOUR - 1, kind: 'client', name: 'argus-probe', protocolVersion: '2025-11-25', count: 2 },
    { hour: NOW_HOUR - 1, kind: 'client', name: 'claude-code', protocolVersion: '2025-11-25', count: 4 },
  ];
  const view = buildActivityView(traffic, NOW, { mcp });
  const v7 = view.windows['7d'].external;
  assert.deepEqual(v7.clients.map((c) => c.name), ['claude-user']);
  assert.equal(v7.unnamedClients.total, 6);
  assert.equal(v7.unnamedClients.sharePct, 60);
  assert.deepEqual(
    v7.unnamedClients.rows.map((r) => [r.name, r.count]),
    [['other-bot', 5], ['other', 1]],
  );
  assert.equal(formatUnnamedClients(v7.unnamedClients), 'Plus 6 unnamed requests (60%): 5 other-bot, 1 other.');
  assert.equal(formatUnnamedClients({ total: 0, sharePct: 0, rows: [] }), '');
  assert.deepEqual(v7.mcp.clients, [
    { name: 'argus-probe', count: 5 },
    { name: 'claude-code', count: 4 },
  ]);
  const geom = computeChartGeometry(v7.buckets, new Set(), null);
  assert.ok(geom.rects.length > 0);
  assert.ok(geom.rects.every((r) => typeof r.idx === 'number' && typeof r.val === 'number' && typeof r.total === 'number' && typeof r.pct === 'number'));
  assert.ok(geom.hits.every((h) => h.barLeft !== undefined && h.barRight !== undefined && h.topY !== undefined && typeof h.total === 'number'));
});

test('ActivityBody uses inline SVG chart without .bar--h utility classes or inline style attributes', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/components/activity/ActivityBody.astro', import.meta.url)),
    'utf8',
  );
  assert.ok(!/\.bar--h\d+/.test(source), 'no generated .bar--h rules remain');
  assert.ok(!/\sstyle=/.test(source), 'no inline style attributes exist in ActivityBody.astro');
});

test('a hit stored as IP-verified, before that check was removed, still counts', () => {
  const fields = { '09|surface|googlebot|/robots.txt|ip-verified': '5', '09|surface|googlebot|/robots.txt|self-reported': '2' };
  const rows = flattenTraffic({ dayHashes: [{ day: '2026-12-30', version: 'v2', fields }] });
  const [googlebot] = buildActivityView(rows, new Date('2026-12-30T10:20:00Z')).windows['7d'].external.clients;
  assert.deepEqual([googlebot.name, googlebot.ver, googlebot.count], ['googlebot', 'self-reported', 7]);
});
