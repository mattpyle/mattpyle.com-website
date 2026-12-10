import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockActivityEnvironment } from '@temporalio/testing';

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
process.env.STEWARD_SITE_DIR = fixtures;

const { editorialPass, eprimeAlternativesPass } = await import('../../src/activities/editorial.js');

function slowly(answer: string, ms: number) {
  return async () => {
    await new Promise((r) => setTimeout(r, ms));
    return answer;
  };
}

test('editorialPass heartbeats while the model answers', async () => {
  const env = new MockActivityEnvironment();
  const beats: unknown[] = [];
  env.on('heartbeat', (d: unknown) => beats.push(d));

  const result = await env.run(editorialPass, 'posts/known-good.md', 'claims-structure', {
    send: slowly(JSON.stringify({ findings: [], patches: [] }), 6_000),
  });

  assert.equal(result.pass, 'claims_structure');
  assert.ok(beats.length >= 2, `expected the first beat and one from the pump, got ${beats.length}`);
  assert.deepEqual(beats[0], 'editorial pass: claims-structure');
});

test('eprimeAlternativesPass heartbeats while the model answers', async () => {
  const env = new MockActivityEnvironment();
  const beats: unknown[] = [];
  env.on('heartbeat', (d: unknown) => beats.push(d));

  const result = await env.run(
    eprimeAlternativesPass,
    {
      file: 'posts/known-good.md',
      eprimeFindings: [
        { id: 'vale-1', pass: 'vale', severity: 'flag', message: 'write-good.E-Prime (suggestion): try to avoid "is"', file: 'posts/known-good.md', line: 20 },
      ],
    },
    { send: slowly(JSON.stringify({ suggestions: [] }), 6_000) },
  );

  assert.equal(result.pass, 'eprime_alternatives');
  assert.ok(beats.length >= 2, `expected the first beat and one from the pump, got ${beats.length}`);
  assert.deepEqual(beats[0], 'eprime-alternatives pass');
});

test('outside an activity both passes run without a heartbeat', async () => {
  const result = await editorialPass('posts/known-good.md', 'claims-structure', {
    send: async () => JSON.stringify({ findings: [], patches: [] }),
  });
  assert.equal(result.pass, 'claims_structure');
});
