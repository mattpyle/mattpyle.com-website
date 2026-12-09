import { WorkflowNotFoundError, WorkflowUpdateFailedError, type Client } from '@temporalio/client';
import { findingWorkflowId } from './findings.js';
import { findingStateQuery, resumeUpdate, type FindingState, type ResumeAccepted } from '../workflows/finding.js';

export class ResumeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeRefused';
  }
}

export interface ResumeRequested extends ResumeAccepted {
  workflowId: string;
}

export async function parkedRun(client: Client, site: string, key: string): Promise<FindingState | null> {
  const handle = client.workflow.getHandle(findingWorkflowId(site, key));
  try {
    if ((await handle.describe()).status.name !== 'RUNNING') return null;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return null;
    throw err;
  }
  const state = await handle.query(findingStateQuery);
  return state.step === 'parked' ? state : null;
}

export async function requestResume(
  client: Client,
  site: string,
  key: string,
  at: string,
  source: 'cli' | 'console' = 'cli',
): Promise<ResumeRequested> {
  const workflowId = findingWorkflowId(site, key);
  const handle = client.workflow.getHandle(workflowId);
  let status: string;
  try {
    status = (await handle.describe()).status.name;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) throw new ResumeRefused(`No run ${workflowId}, so ${key} has nothing to resume.`);
    throw err;
  }
  if (status !== 'RUNNING') {
    throw new ResumeRefused(`The run ${workflowId} has ended (${status.toLowerCase()}), so ${key} has nothing to resume.`);
  }
  try {
    const accepted = await handle.executeUpdate(resumeUpdate, { args: [{ source, at }] });
    return { ...accepted, workflowId };
  } catch (err) {
    if (err instanceof WorkflowUpdateFailedError) {
      const cause = err.cause instanceof Error ? err.cause.message : err.message;
      throw new ResumeRefused(`Steward did not resume ${key}: ${cause}`);
    }
    throw err;
  }
}

export function parkedElsewhereLine(key: string, state: FindingState): string {
  const park = state.parked;
  if (!park) return `${key}'s run is parked; \`steward finding status ${key}\` says where.`;
  return `${key}'s run is parked at its ${park.stage}, not its verify, so there is nothing to verify yet: ${park.moves}`;
}

export function resumedLine(key: string, accepted: ResumeAccepted): string {
  const what =
    accepted.stage === 'verify'
      ? 'verifies the fix on production again'
      : accepted.stage === 'merge'
        ? 'waits on the merge again'
        : accepted.stage === 'deploy'
          ? 'waits on the deploy again'
          : accepted.stage === 'fix'
            ? 'has nothing to run again at its fix park'
            : 'writes the closed PR back again';
  return `The run ${what}. \`steward finding status ${key}\` shows the step.`;
}
