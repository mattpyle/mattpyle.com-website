import { waitUntil } from '@vercel/functions';

/**
 * @param {() => unknown} observe
 * @param {(promise: Promise<unknown>) => void} [keepAlive]
 * @returns {void}
 */
export function observeWithoutFailingResponse(observe, keepAlive = waitUntil) {
  try {
    const pending = observe();
    if (pending instanceof Promise) keepAlive(pending.catch(() => {}));
  } catch {
    return;
  }
}
