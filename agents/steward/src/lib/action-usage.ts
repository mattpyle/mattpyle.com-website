import { METRICS_API_KEY, METRICS_ENDPOINT, NAMESPACE } from '../config.js';

const SCRAPE_TIMEOUT_MS = 10_000;

const TOTAL_FAMILY = 'temporal_cloud_v1_total_action_count';
const BILLABLE_FAMILY = 'temporal_cloud_v1_billable_action_count';

export interface BillableActionRow {
  actionType: string;
  workflowType: string;
  rate: number;
}

export interface ActionUsageSample {
  namespace: string;
  foregroundPerSecond: number;
  billable: BillableActionRow[];
  idle: boolean;
}

function parseSeries(line: string, family: string): { labels: Record<string, string>; value: number } | null {
  if (!line.startsWith(family)) return null;
  const open = line.indexOf('{');
  if (open !== family.length) return null;
  const close = line.lastIndexOf('}');
  if (close < open) return null;

  const labels: Record<string, string> = {};
  const labelText = line.slice(open + 1, close);
  for (const match of labelText.matchAll(/([A-Za-z_][A-Za-z0-9_]*)="([^"]*)"/g)) {
    labels[match[1]] = match[2];
  }

  const value = Number.parseFloat(line.slice(close + 1).trim().split(/\s+/)[0] ?? '');
  if (!Number.isFinite(value)) return null;
  return { labels, value };
}

export function parseActionUsage(text: string, namespace: string): ActionUsageSample {
  let foregroundPerSecond = 0;
  const billable: BillableActionRow[] = [];
  let sawAny = false;

  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith('#')) continue;

    const total = parseSeries(line, TOTAL_FAMILY);
    if (total) {
      if (total.labels.temporal_namespace !== namespace) continue;
      sawAny = true;
      if (total.labels.is_background === 'false') foregroundPerSecond += total.value;
      continue;
    }

    const billableSeries = parseSeries(line, BILLABLE_FAMILY);
    if (billableSeries) {
      if (billableSeries.labels.temporal_namespace !== namespace) continue;
      sawAny = true;
      billable.push({
        actionType: billableSeries.labels.action_type ?? 'unknown',
        workflowType: billableSeries.labels.temporal_workflow_type ?? 'unknown',
        rate: billableSeries.value,
      });
    }
  }

  billable.sort((a, b) => b.rate - a.rate || a.workflowType.localeCompare(b.workflowType));

  return { namespace, foregroundPerSecond, billable, idle: !sawAny };
}

export class ActionUsageSampleError extends Error {
  readonly name = 'ActionUsageSampleError';
}

export async function sampleActionUsage(
  namespace: string = NAMESPACE,
  key: string = METRICS_API_KEY,
): Promise<ActionUsageSample> {
  if (!key) {
    throw new ActionUsageSampleError('TEMPORAL_METRICS_API_KEY is unset');
  }

  let response: Response;
  try {
    response = await fetch(METRICS_ENDPOINT, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ActionUsageSampleError(
      `the metrics endpoint could not be reached: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).trim().slice(0, 200);
    throw new ActionUsageSampleError(
      `the metrics endpoint answered ${response.status}${detail ? `: ${detail}` : ''}`,
    );
  }

  const text = await response.text();
  if (text.trim() === '') {
    throw new ActionUsageSampleError('the metrics endpoint returned an empty body');
  }
  return parseActionUsage(text, namespace);
}
