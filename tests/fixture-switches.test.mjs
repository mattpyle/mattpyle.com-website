import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildActivity } from '../src/lib/activity-summary.mjs';
import { flattenTraffic, readAgentTraffic } from '../src/lib/agent-traffic.mjs';
import { AGED_ORIGIN, FIXTURE_ORIGIN, NO_FIXES_ORIGIN, reportFixture } from '../src/lib/audit-fixture.mjs';
import { reportView } from '../src/lib/audit-report.mjs';

const now = new Date('2026-09-05T13:30:00.000Z');
const ORIGINS = [FIXTURE_ORIGIN, AGED_ORIGIN, NO_FIXES_ORIGIN];

test('a Vercel deployment gets no fixture report for any origin', () => {
  for (const origin of ORIGINS) {
    assert.equal(reportFixture({ env: { AUDIT_REPORT_FIXTURE: '1', VERCEL: '1' }, now, origin }), null, origin);
  }
});

test('without the audit fixture no origin gets a fixture report', () => {
  for (const origin of ORIGINS) {
    assert.equal(reportFixture({ env: {}, now, origin }), null, origin);
  }
});

test('only the fixture module builds a fixture report without asking the environment', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const callers = readdirSync(src, { recursive: true })
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => /\.(astro|mjs|ts)$/.test(file))
    .filter((file) => /\bfixtureAudit\b/.test(readFileSync(`${src}${file}`, 'utf8')));
  assert.deepEqual(callers, ['lib/audit-fixture.mjs']);
});

test('the aged origin offers Run again at every minute of the hour', () => {
  for (let minute = 0; minute < 60; minute += 1) {
    for (const second of [0, 59]) {
      const at = new Date(Date.UTC(2026, 8, 5, 13, minute, second));
      const audit = reportFixture({ env: { AUDIT_REPORT_FIXTURE: '1' }, now: at, origin: AGED_ORIGIN });
      assert.equal(reportView(audit, at).aged, true, at.toISOString());
    }
  }
});

test('the no-fixes origin has no fixes and some checks not judged', () => {
  const audit = reportFixture({ env: { AUDIT_REPORT_FIXTURE: '1' }, now, origin: NO_FIXES_ORIGIN });
  const view = reportView(audit, now);
  assert.deepEqual(view.fixes, []);
  assert.ok(view.errored > 0);
});

const unreachable = async () => {
  throw new Error('no store was configured, so nothing should be fetched');
};
const read = (env, fixture) => readAgentTraffic({ env, fetchImpl: unreachable, now, fixture });

test('a Vercel deployment gets no traffic fixture', async () => {
  assert.deepEqual(await read({ AGENT_TRAFFIC_FIXTURE: '1', VERCEL: '1' }), { ok: false, reason: 'no-store' });
});

test('the empty switch is ignored on a Vercel deployment and without the traffic fixture', async () => {
  for (const env of [{ AGENT_TRAFFIC_FIXTURE: '1', VERCEL: '1' }, {}]) {
    assert.deepEqual(await read(env, 'empty'), { ok: false, reason: 'no-store' }, JSON.stringify(env));
  }
});

test('the empty switch gives a store that answered with nothing counted', async () => {
  const traffic = await read({ AGENT_TRAFFIC_FIXTURE: '1' }, 'empty');
  assert.equal(traffic.ok, true);
  assert.equal(buildActivity(flattenTraffic(traffic), now).counted, false);
});
