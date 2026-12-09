import { WorkflowNotFoundError, WorkflowUpdateFailedError, type Client } from '@temporalio/client';
import { findingWorkflowId } from './findings.js';
import { measureNowUpdate, type MeasureNowAccepted } from '../workflows/finding.js';

export class MeasureNowRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeasureNowRefused';
  }
}

export async function requestMeasureNow(
  client: Client,
  site: string,
  key: string,
  at: string,
  source: 'cli' | 'console' = 'cli',
): Promise<MeasureNowAccepted> {
  const workflowId = findingWorkflowId(site, key);
  const handle = client.workflow.getHandle(workflowId);
  let status: string;
  try {
    status = (await handle.describe()).status.name;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) throw new MeasureNowRefused(`No run ${workflowId}, so ${key} has nothing to measure.`);
    throw err;
  }
  if (status !== 'RUNNING') {
    throw new MeasureNowRefused(`The run ${workflowId} has ended (${status.toLowerCase()}), so ${key} has nothing to measure.`);
  }
  try {
    return await handle.executeUpdate(measureNowUpdate, { args: [{ source, at }] });
  } catch (err) {
    if (err instanceof WorkflowUpdateFailedError) {
      const cause = err.cause instanceof Error ? err.cause.message : err.message;
      throw new MeasureNowRefused(`Steward did not measure ${key}: ${cause}`);
    }
    throw err;
  }
}

export function measuredNowLine(key: string): string {
  return `The run measures ${key} on production now. \`steward finding status ${key}\` shows the attempt and its last result.`;
}
