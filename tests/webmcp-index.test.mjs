import assert from 'node:assert/strict';
import test from 'node:test';
import { createIndexLoader } from '../src/lib/webmcp-index.mjs';

const index = { site: { name: 'Test' }, writing: [], projects: [] };

for (const [name, fail] of [
  ['transport failure', () => Promise.reject(new Error('offline'))],
  ['HTTP failure', () => Response.json(index, { status: 503 })],
  ['invalid JSON', () => new Response('unavailable')],
  ['missing collections', () => Response.json({ site: {} })],
]) {
  test('the next WebMCP call can recover from ' + name, async t => {
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async url => {
      assert.equal(url, '/webmcp/index.json');
      return ++requests === 1 ? fail() : Response.json(index);
    });
    const getIndex = createIndexLoader();
    assert.equal(requests, 0);
    const first = getIndex();
    assert.equal(getIndex(), first);
    await assert.rejects(first);
    assert.equal(requests, 1);
    const next = getIndex();
    assert.equal(getIndex(), next);
    assert.deepEqual(await next, index);
    assert.equal(await getIndex(), await next);
    assert.equal(requests, 2);
  });
}
