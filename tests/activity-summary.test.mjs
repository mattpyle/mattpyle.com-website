import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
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
import { epochHour } from '../src/lib/agent-traffic.mjs';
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

test('client kinds are the four the design distinguishes', () => {
  assert.equal(clientKind('claudebot'), 'agent');
  assert.equal(clientKind('googlebot'), 'agent');
  assert.equal(clientKind('curl'), 'tool');
  assert.equal(clientKind('python'), 'tool');
  assert.equal(clientKind('browser'), 'browser');
  assert.equal(clientKind('other'), 'unknown');
  assert.equal(clientKind('none'), 'unknown');
  assert.equal(clientKind('other-bot'), 'unknown');
  assert.equal(clientKind('steward-audit'), 'agent');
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
    { ...row(1, 'googlebot', '/robots.txt', 4), verification: 'ip-verified' },
    { ...row(2, 'googlebot', '/robots.txt', 1), verification: 'claimed' },
    { ...row(3, 'browser', '/llms.txt', 2), verification: '' },
  ];
  const activity = buildActivity(rows, NOW);
  assert.deepEqual(
    activity.clients.rows.map((entry) => [entry.family, verificationLabel(entry.verification)]),
    [
      ['googlebot', verificationLabel('ip-verified')],
      ['browser', ''],
      ['googlebot', verificationLabel('claimed')],
    ]
  );
  assert.equal(
    new Set(['signed', 'ip-verified', 'claimed'].map(verificationLabel)).size,
    3,
    'each verified state prints its own label',
  );
  assert.ok(['signed', 'ip-verified', 'claimed'].every((state) => verificationLabel(state) !== ''));
  assert.deepEqual(
    activity.verification.map(({ state, total }) => [state, total]),
    [
      ['signed', 0],
      ['ip-verified', 4],
      ['claimed', 1],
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

test('the activity page has a bar rule for every percent the chart can return', () => {
  const percents = new Set([0]);
  for (let count = 1; count <= 200; count += 1) {
    for (const bucket of hourlySeries([row(0, 'curl', '/a', 200), row(1, 'curl', '/b', count)], NOW)) {
      percents.add(bucket.percent);
    }
  }
  assert.ok(percents.size > 2);

  const source = readFileSync(
    fileURLToPath(new URL('../src/components/activity/ActivityBody.astro', import.meta.url)),
    'utf8',
  );
  const css = source.match(/<style>([\s\S]*?)<\/style>/)[1];
  const ruled = new Set();
  postcss.parse(css).walkRules((rule) => {
    for (const match of rule.selector.matchAll(/\.bar--h(\d+)\b/g)) ruled.add(Number(match[1]));
  });

  assert.deepEqual([...percents].filter((percent) => !ruled.has(percent)), []);
});
