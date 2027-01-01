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

for (const phase of ['headers', 'body']) {
  test('the shared deadline covers stalled ' + phase + ' and a later call can recover', async t => {
    const controller = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
    let requests = 0;
    const started = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
      if (++requests > 1) return Response.json(index);
      const stall = () => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      });
      return phase === 'headers' ? stall() : { ok: true, json: stall };
    });
    const load = createIndexLoader();
    const first = load();
    await started.promise;
    const second = load();
    assert.equal(first, second);
    assert.equal(timeout.mock.callCount(), 1);
    assert.equal(timeout.mock.calls[0].arguments[0], 5000);
    controller.abort();
    await assert.rejects(first, /WebMCP index timed out/);
    assert.equal(requests, 1);
    timeout.mock.mockImplementation(() => new AbortController().signal);
    assert.deepEqual(await load(), index);
    assert.equal(await load(), await load());
    assert.equal(timeout.mock.callCount(), 2);
    assert.equal(requests, 2);
  });
}
