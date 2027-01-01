import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUDIT_PLAN_SCHEMA, PUBLIC_CHECK_CONSULTANT_SKILL } from '../../src/lib/public-check.js';
import {
  buildPublicCheckScheduleOptions,
  ensurePublicCheckSchedule,
  PUBLIC_CHECK_SCHEDULE_ID,
} from '../../src/lib/public-check-schedule.js';
import { createLocalEnv } from '../helpers/test-env.js';

test('the check names the consultant skill the site routes to', async () => {
  const siteModule = new URL('../../../../src/lib/a2a-audit-skill.mjs', import.meta.url).href;
  const { CONSULTANT_SKILL_ID } = (await import(siteModule)) as { CONSULTANT_SKILL_ID: string };
  assert.equal(PUBLIC_CHECK_CONSULTANT_SKILL, CONSULTANT_SKILL_ID);
});

test('the check looks for the plan the site sends', async () => {
  const siteModule = new URL('../../../../src/lib/a2a-consultant-skill.mjs', import.meta.url).href;
  const { AUDIT_PLAN_SCHEMA_URL } = (await import(siteModule)) as { AUDIT_PLAN_SCHEMA_URL: string };
  assert.equal(AUDIT_PLAN_SCHEMA, AUDIT_PLAN_SCHEMA_URL);
});

test('the Schedule is daily at 07:20 Vancouver, skips an overlap and catches up for one hour', () => {
  const options = buildPublicCheckScheduleOptions({ input: { origin: 'https://example.test' }, taskQueue: 'q' });
  assert.deepEqual(options.spec, { calendars: [{ hour: 7, minute: 20 }], timezone: 'America/Vancouver' });
  assert.deepEqual(options.policies, { overlap: 'SKIP', catchupWindow: '1 hour', pauseOnFailure: false });
  assert.equal(options.action.workflowExecutionTimeout, '1 hour');
});

test('a second start leaves an existing Schedule as it was', async () => {
  const env = await createLocalEnv();
  const lines: string[] = [];
  const log = { info: (_: object, line: string) => void lines.push(line), error: (_: object, line: string) => void lines.push(line) };
  try {
    const first = { input: { origin: 'https://first.test' }, taskQueue: 'q' };
    assert.equal(await ensurePublicCheckSchedule(env.client.schedule, first, log), 'created');
    await env.client.schedule.getHandle(PUBLIC_CHECK_SCHEDULE_ID).pause('by hand');
    const second = { input: { origin: 'https://second.test' }, taskQueue: 'other' };
    assert.equal(await ensurePublicCheckSchedule(env.client.schedule, second, log), 'exists');
    const description = await env.client.schedule.getHandle(PUBLIC_CHECK_SCHEDULE_ID).describe();
    assert.deepEqual(description.action.args, [{ origin: 'https://first.test' }]);
    assert.equal(description.action.taskQueue, 'q');
    assert.equal(description.state.paused, true);
    assert.deepEqual(lines, ['public check: Schedule created', 'public check: Schedule already exists, left as it is']);
  } finally {
    await env.teardown();
  }
});

test('a create that fails is logged as an error and not thrown', async () => {
  const errors: string[] = [];
  const outcome = await ensurePublicCheckSchedule(
    { create: () => Promise.reject(new Error('refused')) },
    { input: { origin: 'https://first.test' }, taskQueue: 'q' },
    { info: () => assert.fail('nothing to report as done'), error: (_, line) => void errors.push(line) },
  );
  assert.equal(outcome, 'failed');
  assert.equal(errors.length, 1);
});
