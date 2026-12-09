import assert from 'node:assert/strict';
import test from 'node:test';
import { observeWithoutFailingResponse } from '../src/lib/observe-without-failing.mjs';

function collector() {
  const kept = [];
  return { kept, keepAlive: (promise) => kept.push(promise) };
}

function respondAfterObserving(response, observe, keepAlive) {
  observeWithoutFailingResponse(observe, keepAlive);
  return response;
}

test('a recorder that throws synchronously leaves the response as it was', () => {
  const response = new Response('body');
  const { kept, keepAlive } = collector();
  const throws = () => {
    throw new Error('store');
  };
  assert.equal(respondAfterObserving(response, throws, keepAlive), response);
  assert.equal(kept.length, 0);
});

test('a recorder that rejects is kept alive and its rejection goes no further', async () => {
  const response = new Response('body');
  const { kept, keepAlive } = collector();
  const rejects = () => Promise.reject(new Error('store'));
  assert.equal(respondAfterObserving(response, rejects, keepAlive), response);
  assert.equal(kept.length, 1);
  await assert.doesNotReject(kept[0]);
});

test('a recorder that never settles is not waited for', () => {
  const response = new Response('body');
  const { kept, keepAlive } = collector();
  const hangs = () => new Promise(() => {});
  assert.equal(respondAfterObserving(response, hangs, keepAlive), response);
  assert.equal(kept.length, 1);
});

test('a keepAlive that throws does not reach the caller', () => {
  assert.doesNotThrow(() =>
    observeWithoutFailingResponse(
      () => Promise.resolve(),
      () => {
        throw new Error('platform');
      },
    ),
  );
});

test('an observer that returns nothing is run and nothing is kept alive', () => {
  const { kept, keepAlive } = collector();
  let ran = false;
  observeWithoutFailingResponse(() => {
    ran = true;
  }, keepAlive);
  assert.ok(ran);
  assert.equal(kept.length, 0);
});

test('a first observer that throws does not stop the second', () => {
  const { kept, keepAlive } = collector();
  observeWithoutFailingResponse(() => {
    throw new Error('first');
  }, keepAlive);
  observeWithoutFailingResponse(() => Promise.resolve('second'), keepAlive);
  assert.equal(kept.length, 1);
});

test('with no Vercel context the default keepAlive does not throw', () => {
  assert.doesNotThrow(() => observeWithoutFailingResponse(() => Promise.resolve()));
});
