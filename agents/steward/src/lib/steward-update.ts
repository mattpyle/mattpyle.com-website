import type { Client } from '@temporalio/client';

export class UpdateRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdateRefused';
  }
}

export const HEAVY_ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  'buildAndAuditDraft',
  'readFinding',
  'generateHandoff',
  'generateVerifyBlock',
  'readFixChecks',
  'runFindingChecks',
  'runFixer',
  'reviewFixDiff',
  'openFixerPr',
  'writeFindingFix',
  'awaitPreviewDeploy',
]);

export interface BusyWorkflow {
  workflowId: string;
  workflowType: string;
  activityType: string;
}

export type ListingClient = Pick<Client, 'workflow'>;

export async function findBusyWorkflows(client: ListingClient): Promise<BusyWorkflow[]> {
  const busy: BusyWorkflow[] = [];
  for await (const info of client.workflow.list({ query: "ExecutionStatus='Running'" })) {
    const handle = client.workflow.getHandle(info.workflowId, info.runId);
    const description = await handle.describe();
    const pending = description.raw.pendingActivities ?? [];
    const heavy = pending.find((a) => HEAVY_ACTIVITY_TYPES.has(a.activityType?.name ?? ''));
    if (heavy) {
      busy.push({
        workflowId: info.workflowId,
        workflowType: info.type,
        activityType: heavy.activityType?.name ?? '',
      });
    }
  }
  return busy;
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface UpdateDeps {
  git(args: string[]): Promise<GitResult>;
  connect(): Promise<{ client: ListingClient; close(): Promise<void> }>;
  killOrphans(): Promise<number>;
  installedByShim: boolean;
  installStaleReason(): Promise<string | null>;
  log(line: string): void;
}

export interface UpdateOptions {
  force: boolean;
}

export interface UpdateResult {
  from: string;
  to: string;
  reinstallReason: string | null;
}

const EOL_ONLY_PATH = 'agents/steward/scripts/steward.mjs';

async function mustGit(deps: UpdateDeps, args: string[]): Promise<string> {
  const res = await deps.git(args);
  if (res.exitCode !== 0) {
    throw new UpdateRefused(`git ${args.join(' ')} failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

async function dirtyTrackedFiles(deps: UpdateDeps): Promise<string[]> {
  const names = (await mustGit(deps, ['diff', 'HEAD', '--name-only']))
    .split(/\r?\n/)
    .map((n) => n.trim())
    .filter(Boolean);
  const dirty: string[] = [];
  for (const name of names) {
    if (name === EOL_ONLY_PATH) {
      const quiet = await deps.git(['diff', 'HEAD', '--ignore-cr-at-eol', '--quiet', '--', name]);
      if (quiet.exitCode === 0) continue;
    }
    dirty.push(name);
  }
  return dirty;
}

export async function prepareUpdate(options: UpdateOptions, deps: UpdateDeps): Promise<UpdateResult> {
  const branch = await mustGit(deps, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'master') {
    throw new UpdateRefused(
      `The main checkout is on "${branch}", not master. Switch it to master before updating; ` +
        'nothing was changed.',
    );
  }

  const dirty = await dirtyTrackedFiles(deps);
  if (dirty.length > 0) {
    const shown = dirty.slice(0, 5).join(', ') + (dirty.length > 5 ? `, and ${dirty.length - 5} more` : '');
    throw new UpdateRefused(
      `The main checkout has local changes (${shown}). Commit or stash them first; nothing was changed.`,
    );
  }

  if (options.force) {
    deps.log('--force: skipping the check for running heavy activities');
  } else {
    let connection: Awaited<ReturnType<UpdateDeps['connect']>>;
    try {
      connection = await deps.connect();
    } catch (err) {
      throw new UpdateRefused(
        `Could not reach Temporal to check for running heavy activities: ${err instanceof Error ? err.message : String(err)}. ` +
          'Nothing was changed. Fix the connection, or pass --force to update without the check.',
      );
    }
    let busy: BusyWorkflow[];
    try {
      busy = await findBusyWorkflows(connection.client);
    } finally {
      await connection.close();
    }
    if (busy.length > 0) {
      const lines = busy.map((b) => `  ${b.workflowId} (${b.workflowType}) is running ${b.activityType}`);
      throw new UpdateRefused(
        'Refusing to restart the worker: a restart would kill an activity on steward-heavy.\n' +
          `${lines.join('\n')}\n` +
          '  Nothing was changed. Run `steward update` again when it finishes, or pass --force to restart anyway.',
      );
    }
  }

  const from = await mustGit(deps, ['rev-parse', 'HEAD']);
  const pull = await deps.git(['pull', '--ff-only']);
  if (pull.exitCode !== 0) {
    throw new UpdateRefused(
      `git pull --ff-only failed (exit ${pull.exitCode}): ${pull.stderr.trim() || pull.stdout.trim()}. ` +
        'The worker was not touched.',
    );
  }
  const to = await mustGit(deps, ['rev-parse', 'HEAD']);

  const killed = await deps.killOrphans();
  deps.log(killed === 0 ? 'no running stack to stop' : `stopped ${killed} process tree(s)`);

  let reason: string | null = null;
  if (from !== to) {
    const changed = await mustGit(deps, ['diff', '--name-only', from, to, '--', 'package-lock.json']);
    if (changed !== '') reason = 'package-lock.json changed';
  }
  reason ??= await deps.installStaleReason();
  if (reason && deps.installedByShim) {
    throw new UpdateRefused(
      `${reason}, and npm ci has just run. Run \`npm ci\` at the repository root and read its output, then \`steward up\`.`,
    );
  }
  deps.log(from === to ? `already at ${to.slice(0, 7)}` : `${from.slice(0, 7)}..${to.slice(0, 7)}`);

  return { from, to, reinstallReason: reason };
}

export async function spawnThenReplayCheck(deps: {
  spawnWorker(): void;
  replayCheck(): Promise<void>;
  log(line: string): void;
}): Promise<void> {
  deps.spawnWorker();
  try {
    await deps.replayCheck();
  } catch (err) {
    deps.log(`replay check could not run: ${err instanceof Error ? err.message : String(err)}`);
  }
}
