import { HEALTHCHECK_BASE } from '../config.js';
import { log } from './logger.js';
import {
  healthCheckSlug,
  healthPingUrl,
  type HealthSignal,
  type RunShape,
} from './run-health.js';

export interface HealthPingOutcome {
  signal: HealthSignal;
  ok: boolean;
  sent: boolean;
  reason?: string;
}

const PING_TIMEOUT_MS = 10_000;

const PING_ATTEMPTS = 3;

export const PING_RETRY_MS = 2_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function sendHealthPing(
  signal: HealthSignal,
  shape: RunShape,
  base: string = HEALTHCHECK_BASE,
  retryMs: number = PING_RETRY_MS,
): Promise<HealthPingOutcome> {
  if (!base) {
    log.info(
      { signal, ok: shape.ok },
      'health signal not sent — STEWARD_HEALTHCHECK_BASE is unset (alerting is off)',
    );
    return { signal, ok: shape.ok, sent: false, reason: 'STEWARD_HEALTHCHECK_BASE is unset' };
  }

  let url: string;
  try {
    url = healthPingUrl(base, signal, shape.ok);
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`ping base must be http(s), got ${parsed.protocol}`);
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.error({ signal, reason }, 'health signal not sent — the configured ping base is not a URL');
    return { signal, ok: shape.ok, sent: false, reason };
  }

  let lastReason = '';
  for (let attempt = 1; attempt <= PING_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: shape.summary,
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });
      if (response.ok) {
        log.info({ signal, ok: shape.ok, attempt }, 'health signal sent');
        return { signal, ok: shape.ok, sent: true };
      }
      lastReason = `the alerting service answered ${response.status}`;
      if (response.status === 404) {
        lastReason += ` — there is no check with the slug "${healthCheckSlug(signal)}" under that ping key`;
        break;
      }
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
    if (attempt < PING_ATTEMPTS) await sleep(retryMs);
  }

  log.error(
    { signal, ok: shape.ok, reason: lastReason },
    'health signal could not be sent — the check will go late instead',
  );
  return { signal, ok: shape.ok, sent: false, reason: lastReason };
}
