export function observationId() {
  return crypto.randomUUID().replaceAll('-', '');
}

/**
 * @param {(row: object) => unknown} sink
 */
export function observationWriter(sink) {
  let pending = 0;
  return (/** @type {number} */ started, /** @type {() => object | Promise<object>} */ facts) => {
    if (pending >= 32) return;
    pending++;
    const durationMs = Math.min(86400000, Math.max(0, Math.round(performance.now() - started)));
    return Promise.resolve().then(async () => sink({
      v: 2,
      eventId: 'e-' + observationId(),
      observedAt: new Date().toISOString(),
      durationMs,
      ...await facts(),
    })).catch(() => {}).finally(() => { pending--; });
  };
}
