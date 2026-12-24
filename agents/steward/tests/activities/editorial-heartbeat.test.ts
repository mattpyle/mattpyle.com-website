import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockActivityEnvironment } from '@temporalio/testing';
import { setBy } from '../helpers/own-timers.js';
import { untilTrue } from '../helpers/until.js';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
process.env.STEWARD_SITE_DIR = fixtures;

const { editorialPass, eprimeAlternativesPass } = await import('../../src/activities/editorial.js');

const BEAT_MS = 20;

function listen(env: InstanceType<typeof MockActivityEnvironment>) {
  const beats: unknown[] = [];
  env.on('heartbeat', (d: unknown) => beats.push(d));
  const afterSecondBeat = (answer: string) => async () => {
    await untilTrue(() => beats.length >= 2, 'a beat from the pump');
    return { text: answer, model: 'stub-model' };
  };
  return { beats, afterSecondBeat };
}

test('editorialPass heartbeats while the model answers', async () => {
  const env = new MockActivityEnvironment();
  const { beats, afterSecondBeat } = listen(env);

  const result = await env.run(editorialPass, 'posts/known-good.md', 'claims-structure', {
    send: afterSecondBeat(JSON.stringify({ findings: [], patches: [] })),
    heartbeatMs: BEAT_MS,
  });

  assert.equal(result.pass, 'claims_structure');
  assert.ok(beats.length >= 2, `expected the first beat and one from the pump, got ${beats.length}`);
  assert.deepEqual(beats[0], 'editorial pass: claims-structure');
});

test('eprimeAlternativesPass heartbeats while the model answers', async () => {
  const env = new MockActivityEnvironment();
  const { beats, afterSecondBeat } = listen(env);

  const result = await env.run(
    eprimeAlternativesPass,
    {
      file: 'posts/known-good.md',
      eprimeFindings: [
        { id: 'vale-1', pass: 'vale', severity: 'flag', message: 'write-good.E-Prime (suggestion): try to avoid "is"', file: 'posts/known-good.md', line: 20 },
      ],
    },
    { send: afterSecondBeat(JSON.stringify({ suggestions: [] })), heartbeatMs: BEAT_MS },
  );

  assert.equal(result.pass, 'eprime_alternatives');
  assert.ok(beats.length >= 2, `expected the first beat and one from the pump, got ${beats.length}`);
  assert.deepEqual(beats[0], 'eprime-alternatives pass');
});

test('with no interval of its own, the pump beats every five seconds', async (t) => {
  const intervals: (number | undefined)[] = [];
  const real = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', ((beat: () => void, ms?: number) => {
    if (setBy('src/activities/heartbeat.ts')) intervals.push(ms);
    return real(beat, ms);
  }) as typeof setInterval);
  clearInterval(setInterval(() => undefined, 3_000));
  const send = async () => ({ text: JSON.stringify({ findings: [], patches: [] }), model: 'stub-model' });
  await new MockActivityEnvironment().run(editorialPass, 'posts/known-good.md', 'claims-structure', { send });
  assert.deepEqual(intervals, [5_000]);
});

test('outside an activity both passes run without a heartbeat', async () => {
  const result = await editorialPass('posts/known-good.md', 'claims-structure', {
    send: async () => ({ text: JSON.stringify({ findings: [], patches: [] }), model: 'stub-model' }),
  });
  assert.equal(result.pass, 'claims_structure');
});
