import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { ApplicationFailure as ClientApplicationFailure, Client, WorkflowUpdateFailedError, WorkflowUpdateStage, type WorkflowHandle } from '@temporalio/client';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { bounded, createLocalEnv } from '../helpers/test-env.js';
import { createFindingsWorkers } from '../helpers/findings-workers.js';
import { workflowBundle } from '../helpers/workflow-bundle.js';
import { settings, STOPS_AT_VERDICT } from '../helpers/verdict-measure.js';
import { DEFECT_FINDING, ORIGIN } from '../helpers/finding-fixtures.js';
import { fixAnswerText, requestFix, type FindingFixDeps } from '../../src/lib/finding-fix.js';
import { findingPath, findingWorkflowId, type FindingVerdict, type VerificationRow } from '../../src/lib/findings.js';
import type { VerifyCheck } from '../../src/lib/verify-checks.js';
import type { FindingSettings } from '../../src/activities/findings.js';
import {
  FIX_ENDS_AT_VERDICT,
  findingStateQuery,
  findingWorkflow,
  fixSignal,
  requestFixUpdate,
  verdictSignal,
  type FindingState,
  type FindingWorkflowInput,
  type FixAccepted,
} from '../../src/workflows/finding.js';

const FINDINGS = 'steward-findings';
const SITE = 'mattpyle-com';
const REPO = 'mattpyle/argus';
const CHECK: VerifyCheck = { url: `${ORIGIN}/llms.txt`, kind: 'status', expect: 200 } as VerifyCheck;
const ROW = (pass: boolean): VerificationRow => ({ n: 1, url: CHECK.url, kind: 'status', pass, expected: '200', measured: pass ? '200' : '404' });
const APPROVE: FindingVerdict = { status: 'approved', reason: 'Real.', source: 'cli', at: '2026-12-10T08:00:00Z' };
const ASK = { source: 'cli' as const, at: '2026-12-10T08:01:00Z' };

let env: TestWorkflowEnvironment;
let client: Client;

before(async () => {
  env = await createLocalEnv();
  client = new Client({ connection: env.connection, namespace: env.namespace });
}, { timeout: 120_000 });

after(async () => {
  await env?.teardown();
});

interface Gate {
  wait: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

interface Scene {
  holdWrite?: Gate;
  holdChecks?: Gate;
  production?: boolean;
  atVerdict?: () => Promise<FindingSettings>;
}

function activitiesFor(scene: Scene) {
  const called: string[] = [];
  const none = { findingCommitSha: null, indexCommitSha: null, commitSha: null };
  let settingsReads = 0;
  const activities = {
    writeFindingVerdict: async () => {
      called.push('writeFindingVerdict');
      if (scene.holdWrite) await Promise.race([scene.holdWrite.wait, Context.current().cancelled]);
      return none;
    },
    readFinding: async () => ({ text: DEFECT_FINDING, sha: 'f1' }),
    readVerifyBlock: async () => ({ handoff: null, hasBlock: true, checks: [CHECK], source: 'finding' as const }),
    runFindingChecks: async () => {
      called.push('runFindingChecks');
      if (scene.holdChecks) await scene.holdChecks.wait;
      const rows = [ROW(scene.production === true)];
      return { results: rows, passed: rows.every((row) => row.pass), ranAt: '2026-12-10T08:02:00.000Z' };
    },
    writeFindingVerdictMeasure: async () => ({ commitSha: 'm1' }),
    readFindingSettings: async () => {
      settingsReads++;
      if (settingsReads === 1 && scene.atVerdict) return scene.atVerdict();
      return settings();
    },
    requestFixSlot: async () => ({ paths: [], dispatched: false }),
    fixBaseCheck: async () => {
      if (Context.current().info.attempt === 1) called.push('fixBaseCheck');
      throw ApplicationFailure.retryable('no result for master yet', 'BaseNotKnown');
    },
  };
  return { activities, called };
}

function lifecycleInput(key: string): FindingWorkflowInput {
  return {
    site: SITE,
    key,
    repo: REPO,
    findingPath: findingPath(SITE, key),
    indexPath: `sites/${SITE}/findings/INDEX.md`,
    stopAfter: 'resolved',
    handoffPath: `sites/${SITE}/handoffs/${key}.md`,
    branch: `fix/finding-${key}`,
    origin: ORIGIN,
  };
}

async function until(handle: WorkflowHandle, done: (state: FindingState) => boolean, what: string): Promise<FindingState> {
  for (let i = 0; i < 400; i++) {
    const state: FindingState = await handle.query(findingStateQuery);
    if (done(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the run did not reach ${what}`);
}

async function scene<T>(s: Scene, body: (called: string[]) => Promise<T>): Promise<T> {
  const { activities, called } = activitiesFor(s);
  const workers = await createFindingsWorkers({
    connection: env.nativeConnection,
    workflowBundle: await workflowBundle(),
    activities,
    taskQueue: FINDINGS,
  });
  return workers.runUntil(bounded(body(called)));
}

async function startWithVerdict(key: string): Promise<WorkflowHandle> {
  return client.workflow.signalWithStart(findingWorkflow, {
    workflowId: findingWorkflowId(SITE, key),
    taskQueue: FINDINGS,
    args: [lifecycleInput(key)],
    signal: verdictSignal,
    signalArgs: [APPROVE],
  });
}

async function askEarly(handle: WorkflowHandle, updateId: string) {
  return handle.startUpdate(requestFixUpdate, { args: [ASK], updateId, waitForStage: WorkflowUpdateStage.ACCEPTED });
}

async function stillWaiting<T>(outcome: Promise<T>, ms = 300): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const later = new Promise<'waiting'>((resolve) => {
    timer = setTimeout(() => resolve('waiting'), ms);
  });
  const settled = outcome.then(
    () => 'settled' as const,
    () => 'settled' as const,
  );
  const answer = await Promise.race([settled, later]);
  clearTimeout(timer);
  return answer === 'waiting';
}

async function refusal(outcome: Promise<unknown>): Promise<string> {
  const err = await outcome.then(
    () => assert.fail('the Update was expected to fail'),
    (e: unknown) => e,
  );
  const cause = (err as { cause?: Error }).cause;
  return cause?.message ?? String(err);
}

test('signalWithStart and request-fix back to back: the Update is accepted at the verdict, waits through the write, and the run reaches fixing', async () => {
  const key = 'wait-back-to-back--page';
  const hold = gate();
  await scene({ holdWrite: hold }, async (called) => {
    const handle = await startWithVerdict(key);
    const update = await askEarly(handle, 'request-fix-back-to-back');
    const outcome = update.result();
    const accepted = await until(handle, (s) => s.step === 'waiting-verdict' && called.includes('writeFindingVerdict'), 'the verdict write');
    assert.equal(accepted.fixAttempts, 0);
    assert.ok(await stillWaiting(outcome), 'the Update waits while the verdict is written');
    hold.open();
    const taken: FixAccepted = await outcome;
    assert.equal(taken.attempt, 1);
    assert.equal(taken.priorPrUrl, null);
    const fixing = await until(handle, (s) => s.step === 'fixing' && Boolean(s.fixWorkflowId), 'the fix child');
    assert.equal(fixing.fixAttempts, 1);
    await handle.terminate('test over');
  });
});

test('request-fix sent while the run measures at its verdict waits for the measurement, then takes the fix', async () => {
  const key = 'wait-measuring--page';
  const hold = gate();
  await scene({ holdChecks: hold }, async (called) => {
    const handle = await startWithVerdict(key);
    await until(handle, (s) => s.step === 'measuring' && called.includes('runFindingChecks'), 'measuring');
    const update = await askEarly(handle, 'request-fix-measuring');
    const outcome = update.result();
    assert.ok(await stillWaiting(outcome), 'the Update waits while the checks run');
    hold.open();
    assert.equal((await outcome).attempt, 1);
    await until(handle, (s) => s.step === 'fixing', 'fixing');
    await handle.terminate('test over');
  });
});

test('a second early request-fix is refused while the first waits', async () => {
  const key = 'wait-second-ask--page';
  const hold = gate();
  await scene({ holdChecks: hold }, async (called) => {
    const handle = await startWithVerdict(key);
    await until(handle, () => called.includes('runFindingChecks'), 'measuring');
    const first = await askEarly(handle, 'request-fix-first');
    const firstOutcome = first.result();
    const second = await askEarly(handle, 'request-fix-second');
    assert.match(await refusal(second.result()), /A fix is already asked for: the run takes it once it waits for a fix\./);
    hold.open();
    assert.equal((await firstOutcome).attempt, 1);
    await handle.terminate('test over');
  });
});

test('a fix signal while request-fix waits is ignored, and the run starts one attempt for the Update', async () => {
  const key = 'wait-signal-too--page';
  const hold = gate();
  await scene({ holdChecks: hold }, async (called) => {
    const handle = await startWithVerdict(key);
    await until(handle, () => called.includes('runFindingChecks'), 'measuring');
    const update = await askEarly(handle, 'request-fix-with-signal');
    const outcome = update.result();
    await handle.signal(fixSignal, ASK);
    hold.open();
    assert.equal((await outcome).attempt, 1, 'the Update takes the fix, not "a fix in flight"');
    const fixing = await until(handle, (s) => s.step === 'fixing', 'fixing');
    assert.equal(fixing.fixAttempts, 1);
    await handle.terminate('test over');
  });
});

test('a waiting request-fix on a run whose site stops at the verdict is refused with the handler text, and the run ends', async () => {
  const key = 'wait-settings-stop--page';
  const hold = gate();
  await scene({ holdWrite: hold, atVerdict: async () => STOPS_AT_VERDICT }, async () => {
    const handle = await startWithVerdict(key);
    const update = await askEarly(handle, 'request-fix-settings-stop');
    const outcome = update.result();
    hold.open();
    assert.equal(await refusal(outcome), FIX_ENDS_AT_VERDICT);
    await handle.result();
  });
});

test('a waiting request-fix on a run that resolves at its verdict is refused with the measurement, and the run ends resolved', async () => {
  const key = 'wait-resolved--page';
  const hold = gate();
  await scene({ holdChecks: hold, production: true }, async (called) => {
    const handle = await startWithVerdict(key);
    await until(handle, () => called.includes('runFindingChecks'), 'measuring');
    const update = await askEarly(handle, 'request-fix-resolved');
    const outcome = update.result();
    hold.open();
    assert.match(await refusal(outcome), /resolved the finding at its verdict \(1 of 1 checks pass on production\), so there is nothing to fix\./);
    const result = (await handle.result()) as { outcome: string };
    assert.equal(result.outcome, 'resolved');
  });
});

test('a waiting request-fix on a run parked at the settings gate is refused, and the CLI says to resume first', async () => {
  const key = 'wait-settings-park--page';
  const hold = gate();
  const failing = async (): Promise<FindingSettings> => {
    throw ApplicationFailure.nonRetryable('Bad credentials', 'AuthError');
  };
  await scene({ holdWrite: hold, atVerdict: failing }, async () => {
    const handle = await startWithVerdict(key);
    const update = await askEarly(handle, 'request-fix-settings-park');
    const outcome = update.result();
    hold.open();
    const err = await outcome.then(() => assert.fail('the Update was expected to fail'), (e: unknown) => e);
    const text = fixAnswerText(handle.workflowId, err);
    assert.match(text ?? '', /send resume so it reads them again\./);
    assert.match(text ?? '', /Resume the run with `steward finding resume`, then ask for the fix again\./);
    await handle.terminate('test over');
  });
});

test('a run cancelled during its verdict write fails the waiting Update, and the CLI says the run ended', async () => {
  const key = 'wait-cancelled--page';
  const hold = gate();
  await scene({ holdWrite: hold }, async (called) => {
    const handle = await startWithVerdict(key);
    const update = await askEarly(handle, 'request-fix-cancelled');
    const failed = update.result().then(
      () => assert.fail('the Update was expected to fail'),
      (e: unknown) => e,
    );
    await until(handle, () => called.includes('writeFindingVerdict'), 'the verdict write');
    await handle.cancel();
    await handle.result().catch(() => undefined);
    const err = await failed;
    assert.equal((err as { cause?: Error }).cause?.constructor.name, 'CancelledFailure');
    assert.match(fixAnswerText(handle.workflowId, err) ?? '', /ended before it waited for a fix, so it took no fix request/);
    hold.open();
  });
});

function cliDeps(called: string[], ids: string[]): FindingFixDeps {
  let n = 0;
  return {
    client,
    repo: REPO,
    taskQueue: FINDINGS,
    origin: ORIGIN,
    readFinding: async () => ({
      data: { status: 'approved', kind: 'defect', verdict_reason: 'Approved.', verdict_at: '2026-12-10T08:00:00.000Z', verdict_source: 'cli' },
      text: DEFECT_FINDING,
    }),
    readPr: async () => 'open',
    returnFinding: async () => ({ commitSha: null }),
    say: (line) => called.push(line),
    waitMs: 20_000,
    updateId: () => {
      const id = `request-fix-test-${++n}`;
      ids.push(id);
      return id;
    },
  };
}

test('a run with no verdict refuses the first send; the second send, with a fresh Update ID, is accepted', async () => {
  const key = 'wait-no-verdict--page';
  await scene({}, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: findingWorkflowId(SITE, key),
      taskQueue: FINDINGS,
      args: [lifecycleInput(key)],
    });
    await until(handle, (s) => s.step === 'waiting-verdict', 'waiting-verdict');
    const said: string[] = [];
    const ids: string[] = [];
    const requested = await requestFix(cliDeps(said, ids), SITE, key);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    assert.equal(requested.started, false);
    assert.equal((await requested.accepted!.result()).attempt, 1);
    await until(handle, (s) => s.step === 'fixing', 'fixing');
    await handle.terminate('test over');
  });
});

test('requestFix makes no describe call and no state query', async () => {
  const key = 'wait-no-describe--page';
  await scene({}, async () => {
    const forbidden: string[] = [];
    const guard = <H extends WorkflowHandle>(handle: H): H =>
      new Proxy(handle, {
        get(target, prop, receiver) {
          if (prop === 'describe' || prop === 'query') {
            return () => {
              forbidden.push(String(prop));
              throw new Error(`requestFix called ${String(prop)}`);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    const workflow = new Proxy(client.workflow, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop === 'getHandle') return (...args: Parameters<typeof target.getHandle>) => guard(target.getHandle(...args));
        if (prop === 'signalWithStart') {
          return async (...args: Parameters<typeof target.signalWithStart>) => guard(await target.signalWithStart(...args));
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const guarded = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'workflow') return workflow;
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const said: string[] = [];
    const requested = await requestFix({ ...cliDeps(said, []), client: guarded }, SITE, key);
    assert.equal(requested.started, true);
    assert.deepEqual(forbidden, []);
    assert.equal((await requested.accepted!.result()).attempt, 1);
    await client.workflow.getHandle(findingWorkflowId(SITE, key)).terminate('test over');
  });
});

test('a run that completes while request-fix still waits answers AcceptedUpdateCompletedWorkflow, which the CLI words as an ended run', () => {
  const err = new WorkflowUpdateFailedError(
    'Workflow Update failed',
    ClientApplicationFailure.create({ message: 'Workflow Update failed because the Workflow completed before the Update completed.', type: 'AcceptedUpdateCompletedWorkflow' }),
  );
  assert.match(fixAnswerText('finding/mattpyle-com/k', err) ?? '', /ended before it waited for a fix, so it took no fix request/);
});

const SLOW_MS = 300;

function slowClient(delayed: string[]): Client {
  const service = new Proxy(env.connection.workflowService, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (prop !== 'updateWorkflowExecution' && prop !== 'pollWorkflowExecutionUpdate') return value;
      return async (...args: unknown[]) => {
        delayed.push(String(prop));
        await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
        return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
      };
    },
  });
  const connection = new Proxy(env.connection, {
    get(target, prop, receiver) {
      if (prop === 'workflowService') return service;
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return new Client({ connection, namespace: env.namespace });
}

test('on a link that holds every Update call past the old grace, a run that ends at its verdict still takes the replace path', async () => {
  const key = 'wait-slow-link-verdict-run--page';
  await scene({}, async () => {
    const old = await client.workflow.start(findingWorkflow, {
      workflowId: findingWorkflowId(SITE, key),
      taskQueue: FINDINGS,
      args: [{ ...lifecycleInput(key), stopAfter: 'verdict' }],
    });
    await until(old, (s) => s.step === 'waiting-verdict', 'waiting-verdict');
    const delayed: string[] = [];
    const ids: string[] = [];
    const requested = await requestFix({ ...cliDeps([], ids), client: slowClient(delayed) }, SITE, key);
    assert.ok(delayed.filter((call) => call === 'updateWorkflowExecution').length >= 2, 'both sends went through the slow link');
    assert.equal(requested.replacedVerdictRun, true, 'the refusal was read, not taken for acceptance');
    assert.equal(ids.length, 2);
    assert.equal((await requested.accepted!.result()).attempt, 1);
    await until(client.workflow.getHandle(findingWorkflowId(SITE, key)), (s) => s.step === 'fixing', 'fixing');
    await client.workflow.getHandle(findingWorkflowId(SITE, key)).terminate('test over');
  });
});

test('on the same slow link, a run with no verdict still takes the signalWithStart path', async () => {
  const key = 'wait-slow-link-no-verdict--page';
  await scene({}, async () => {
    const handle = await client.workflow.start(findingWorkflow, {
      workflowId: findingWorkflowId(SITE, key),
      taskQueue: FINDINGS,
      args: [lifecycleInput(key)],
    });
    await until(handle, (s) => s.step === 'waiting-verdict', 'waiting-verdict');
    const delayed: string[] = [];
    const ids: string[] = [];
    const requested = await requestFix({ ...cliDeps([], ids), client: slowClient(delayed) }, SITE, key);
    assert.ok(delayed.length >= 2);
    assert.equal(ids.length, 2, 'the NoVerdict refusal sent the verdict and asked again');
    assert.equal(requested.started, false);
    assert.equal((await requested.accepted!.result()).attempt, 1);
    await handle.terminate('test over');
  });
});
