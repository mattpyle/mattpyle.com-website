import { createWebMcpObserver } from './webmcp-observations.mjs';

/** @param {string | undefined} start */
export function browserReports(start) {
  if (location.origin !== 'https://www.mattpyle.com' || !start || !/^\d{13}$/.test(start)) return;
  const active = () => Date.now() >= Number(start) && Date.now() < Number(start) + 604800000;
  /** @type {object[]} */
  const batch = [];
  let remaining = 24;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const rows = batch.splice(0);
    if (!rows.length || !active()) return;
    try {
      void fetch('/webmcp/report.json', {
        method: 'POST', body: JSON.stringify(rows), headers: { 'Content-Type': 'application/json' },
        mode: 'same-origin', credentials: 'omit', referrerPolicy: 'origin', redirect: 'error',
        keepalive: true, signal: AbortSignal.timeout(2500),
      }).catch(() => {});
    } catch {
      return;
    }
  }
  window.addEventListener('pagehide', flush);
  return createWebMcpObserver(row => {
    if (!active() || !remaining) return;
    remaining--;
    batch.push(row);
    if (batch.length === 4) flush();
    else timer ??= setTimeout(flush, 200);
  });
}
