import { createHmac } from 'node:crypto';
import { deliverObservation } from './observation-delivery.mjs';
import { observeWithoutFailingResponse } from './observe-without-failing.mjs';

const fields = ['v', 'source', 'eventId', 'documentRef', 'observedAt', 'durationMs', 'tool', 'outcome', 'resultBucket'];
const tools = ['describe_site', 'search_content', 'get_recent_writing', 'list_related_sites'];

/** @param {Record<string, unknown>} row */
function valid(row) {
  if (!row || typeof row !== 'object' || Object.keys(row).length !== fields.length ||
      !fields.every(key => Object.hasOwn(row, key))) return false;
  const { v, source, eventId, documentRef, observedAt, durationMs, tool, outcome, resultBucket } = row;
  if (v !== 2 || source !== 'webmcp' || typeof eventId !== 'string' || !/^e-[a-f0-9]{32}$/.test(eventId) ||
      typeof documentRef !== 'string' || !/^doc-[a-f0-9]{32}$/.test(documentRef) ||
      typeof observedAt !== 'string' || observedAt.length !== 24 ||
      !Number.isFinite(Date.parse(observedAt)) || new Date(observedAt).toISOString() !== observedAt ||
      Math.abs(Date.parse(observedAt) - Date.now()) > 60000 ||
      typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 0 || durationMs > 86400000 ||
      typeof tool !== 'string' || !tools.includes(tool)) return false;
  if (outcome === 'exception') return resultBucket === null;
  if (tool === 'describe_site') return outcome === 'success' && resultBucket === null;
  if (outcome === 'blank') return tool === 'search_content' && resultBucket === '0';
  if (outcome === 'empty') return resultBucket === '0';
  return outcome === 'success' && typeof resultBucket === 'string' && ['1', '2-5', '6+'].includes(resultBucket);
}

/** @param {Request} request */
async function readBatch(request) {
  const reader = request.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(2048);
  let size = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 2000);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) return;
      bytes.set(value, size);
      size += value.length;
    }
    if (expired) return;
    const rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (!Array.isArray(rows) || !rows.length || rows.length > 4 || !rows.every(valid)) return;
    if (new Set(rows.map(row => row.eventId)).size !== rows.length ||
        !rows.every(row => row.documentRef === rows[0].documentRef)) return;
    return rows;
  } catch {
    return;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}

/** @param {number} status */
function reply(status) {
  return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** @param {Record<string, string | undefined>} env */
export function webMcpEndpoint(env) {
  const { EBSY_WEBMCP_ENABLED: enabled, EBSY_WEBMCP_TOKEN: token, EBSY_WEBMCP_KEY: key, PUBLIC_WEBMCP_START: start } = env;
  const reserved = [env.EBSY_HTTP_TOKEN, env.EBSY_A2A_TOKEN, env.EBSY_A2A_KEY, env.EBSY_MCP_TOKEN, env.EBSY_MCP_KEY];
  let minute = 0;
  let remaining = 0;
  return async (/** @type {Request} */ request) => {
    if (enabled !== 'true' || env.VERCEL !== '1' || env.VERCEL_ENV !== 'production' ||
        !start || !/^\d{13}$/.test(start) || Date.now() < Number(start) || Date.now() >= Number(start) + 604800000 ||
        !token || !/^[A-Za-z0-9._~-]{32,}$/.test(token) || !key || !/^[a-f0-9]{64}$/.test(key) ||
        token === key || reserved.includes(key) || reserved.includes(token)) return reply(404);
    const h = request.headers;
    if (request.method !== 'POST' || request.url !== 'https://www.mattpyle.com/webmcp/report.json' ||
        h.get('origin') !== 'https://www.mattpyle.com' || h.get('sec-fetch-site') !== 'same-origin') return reply(403);
    if (h.get('content-type') !== 'application/json' || h.has('content-encoding')) return reply(415);
    if (Number(h.get('content-length')) > 2048) return reply(413);
    const now = Math.floor(Date.now() / 60000);
    if (minute !== now) {
      minute = now;
      remaining = 30;
    }
    if (!remaining) return reply(429);
    remaining--;
    const rows = await readBatch(request);
    if (!rows) return reply(400);
    const alias = (/** @type {string} */ value) => createHmac('sha256', Buffer.from(key, 'hex')).update(value).digest('hex').slice(0, 32);
    const received = Date.now();
    if (received >= Number(start) + 604800000) return reply(404);
    observeWithoutFailingResponse(() => Promise.allSettled(rows.map(row => deliverObservation(
      'https://ebsy-receiver.vercel.app/webmcp', token, {
        ...row, eventId: 'e-' + alias(row.eventId), documentRef: 'doc-' + alias(row.documentRef),
        observedAt: new Date(Math.min(received, Date.parse(row.observedAt))).toISOString(),
      }
    ))));
    return reply(202);
  };
}
