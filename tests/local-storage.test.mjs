import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/dom-stub.mjs';
import { saveToLocalStorage } from '../src/lib/local-storage.mjs';

test('saveToLocalStorage writes the value and says it saved', () => {
  assert.equal(saveToLocalStorage('mattpyle:test', 'kept'), true);
  assert.equal(localStorage.getItem('mattpyle:test'), 'kept');
  localStorage.removeItem('mattpyle:test');
});

test('saveToLocalStorage says it did not save when storage refuses the write, and does not throw', (t) => {
  t.mock.method(localStorage, 'setItem', () => {
    throw new Error('QuotaExceededError');
  });
  assert.equal(saveToLocalStorage('mattpyle:test', 'lost'), false);
});
