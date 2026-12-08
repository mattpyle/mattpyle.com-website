import assert from 'node:assert/strict';
import test from 'node:test';
import { wireCopyButton, writeClipboardText } from '../src/lib/clipboard.mjs';

function fakeButton(label = 'Copy') {
  /** @type {Array<() => Promise<void>>} */
  const listeners = [];
  return {
    disabled: true,
    textContent: label,
    dataset: /** @type {Record<string, string | undefined>} */ ({}),
    addEventListener(type, handler) {
      if (type === 'click') listeners.push(handler);
    },
    async click() {
      for (const handler of listeners) await handler();
    },
    listenerCount() {
      return listeners.length;
    },
  };
}

function fakeTimers() {
  let nextId = 1;
  /** @type {Map<number, { fn: () => void, ms: number }>} */
  const scheduled = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    },
    pending() {
      return scheduled.size;
    },
    flushAll() {
      const entries = [...scheduled.entries()];
      scheduled.clear();
      for (const [, entry] of entries) entry.fn();
    },
  };
}

test('writeClipboardText returns true when writeText succeeds and false otherwise', async () => {
  const written = [];
  const ok = await writeClipboardText('hello', {
    writeText: async (value) => {
      written.push(value);
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(written, ['hello']);

  const failed = await writeClipboardText('hello', {
    writeText: async () => {
      throw new Error('denied');
    },
  });
  assert.equal(failed, false);

  assert.equal(await writeClipboardText('hello', null), false);
  assert.equal(await writeClipboardText('hello', {}), false);
});

test('wireCopyButton enables the button, avoids double-wiring and resets after timeout', async () => {
  const button = fakeButton();
  const label = { textContent: 'Copy' };
  const status = { textContent: '' };
  const timers = fakeTimers();
  const written = [];

  const first = wireCopyButton(/** @type {any} */ (button), {
    getText: () => 'curl -sS https://example.com',
    labelElement: label,
    statusElement: status,
    copiedStatus: 'Copied Fast audit to clipboard.',
    clipboard: {
      writeText: async (value) => {
        written.push(value);
      },
    },
    timers: /** @type {any} */ (timers),
  });
  const second = wireCopyButton(/** @type {any} */ (button), {
    getText: () => 'ignored',
  });

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(button.disabled, false);
  assert.equal(button.listenerCount(), 1);

  await button.click();
  assert.deepEqual(written, ['curl -sS https://example.com']);
  assert.equal(button.dataset.state, 'copied');
  assert.equal(label.textContent, 'Copied');
  assert.equal(status.textContent, 'Copied Fast audit to clipboard.');
  assert.equal(timers.pending(), 1);

  timers.flushAll();
  assert.equal(button.dataset.state, undefined);
  assert.equal(label.textContent, 'Copy');
  assert.equal(status.textContent, '');
});

test('wireCopyButton reports failure when async getText throws or clipboard rejects', async () => {
  const button = fakeButton('copy markdown');
  const label = { textContent: 'copy markdown' };
  const status = { textContent: '' };
  const timers = fakeTimers();

  wireCopyButton(/** @type {any} */ (button), {
    readyKey: 'railCopyReady',
    getText: async () => {
      throw new Error('network failed');
    },
    labelElement: label,
    statusElement: status,
    idleLabel: 'copy markdown',
    copiedLabel: 'copied ✓',
    failedLabel: 'copy failed',
    failedStatus: 'Could not copy Markdown.',
    clearStatusOnReset: false,
    timers: /** @type {any} */ (timers),
  });

  await button.click();
  assert.equal(button.dataset.railCopyReady, 'true');
  assert.equal(button.dataset.state, 'failed');
  assert.equal(label.textContent, 'copy failed');
  assert.equal(status.textContent, 'Could not copy Markdown.');

  timers.flushAll();
  assert.equal(label.textContent, 'copy markdown');
  assert.equal(button.dataset.state, undefined);
  assert.equal(status.textContent, 'Could not copy Markdown.');
});

test('wireCopyButton cancels the previous reset timer on rapid repeated clicks', async () => {
  const button = fakeButton();
  const label = { textContent: 'Copy' };
  const status = { textContent: '' };
  const timers = fakeTimers();
  let count = 0;

  wireCopyButton(/** @type {any} */ (button), {
    getText: () => `snippet-${++count}`,
    labelElement: label,
    statusElement: status,
    clipboard: { writeText: async () => {} },
    timers: /** @type {any} */ (timers),
  });

  await button.click();
  await button.click();
  assert.equal(timers.pending(), 1);
  assert.equal(button.dataset.state, 'copied');
});
