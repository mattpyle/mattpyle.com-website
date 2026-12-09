import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.STEWARD_SITE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
);

const { resolveRunStamp } = await import('../../src/activities/scorecard.js');

test('iso is YYYY-MM-DD and matches the calendar date embedded in timestamp', async () => {
  const stamp = await resolveRunStamp('America/Vancouver');
  assert.match(stamp.iso, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(stamp.timestamp.startsWith(stamp.iso), `timestamp ${stamp.timestamp} should start with iso ${stamp.iso}`);
});

test('timestamp carries a real UTC offset, never Z', async () => {
  const stamp = await resolveRunStamp('America/Vancouver');
  assert.match(stamp.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.ok(!stamp.timestamp.endsWith('Z'));
});

test('UTC timezone produces a +00:00 offset', async () => {
  const stamp = await resolveRunStamp('UTC');
  assert.match(stamp.timestamp, /\+00:00$/);
});

test('a known 06:00Z instant falls on the previous calendar day in America/Vancouver', () => {
  const instant = new Date('2026-07-23T06:00:00.000Z');
  const iso = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Vancouver',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
  assert.equal(iso, '2026-07-22');
});
