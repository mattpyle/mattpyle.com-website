import { METRICS_API_KEY, NAMESPACE } from '../config.js';
import { sampleActionUsage } from '../lib/action-usage.js';
import { sendHealthPing, type HealthPingOutcome } from '../lib/health-ping.js';
import { log } from '../lib/logger.js';
import {
  ACTION_RATE_ALERT_PER_SECOND,
  actionUsageShape,
  actionUsageUnavailableShape,
  type HealthSignal,
  type RunShape,
} from '../lib/run-health.js';

export interface ReportRunHealthInput {
  signal: HealthSignal;
  shape: RunShape;
}

export async function reportRunHealth(input: ReportRunHealthInput): Promise<HealthPingOutcome> {
  return sendHealthPing(input.signal, input.shape);
}

export interface ActionUsageOutcome extends HealthPingOutcome {
  summary: string;
  foregroundPerSecond: number | null;
}

export async function checkActionUsage(): Promise<ActionUsageOutcome> {
  if (!METRICS_API_KEY) {
    const reason = 'TEMPORAL_METRICS_API_KEY is unset';
    log.info({ activity: 'checkActionUsage' }, `action usage not sampled — ${reason} (the check is off)`);
    return {
      signal: 'action-usage',
      ok: true,
      sent: false,
      reason,
      summary: `Action usage was not sampled: ${reason}, so the check is off.`,
      foregroundPerSecond: null,
    };
  }

  let shape: RunShape;
  let foregroundPerSecond: number | null = null;

  try {
    const sample = await sampleActionUsage();
    foregroundPerSecond = sample.foregroundPerSecond;
    shape = actionUsageShape(sample, ACTION_RATE_ALERT_PER_SECOND);
    log.info(
      {
        activity: 'checkActionUsage',
        ok: shape.ok,
        namespace: sample.namespace,
        foregroundPerSecond: sample.foregroundPerSecond,
        billableSeries: sample.billable.length,
        idle: sample.idle,
        threshold: ACTION_RATE_ALERT_PER_SECOND,
      },
      shape.ok ? 'action usage is within the alert threshold' : 'action usage is above the alert threshold',
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    shape = actionUsageUnavailableShape(NAMESPACE, reason);
    log.warn(
      { activity: 'checkActionUsage', namespace: NAMESPACE, reason },
      'action usage could not be sampled',
    );
  }

  const outcome = await sendHealthPing('action-usage', shape);
  return { ...outcome, summary: shape.summary, foregroundPerSecond };
}
