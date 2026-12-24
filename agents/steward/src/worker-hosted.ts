import { Client } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import {
  HEALTHCHECK_BASE,
  METRICS_API_KEY,
  IS_TEMPORAL_CLOUD,
  NAMESPACE,
  PROD_ORIGIN,
  REPO_ROOT,
  TEMPORAL_ADDRESS,
  WORKER_READY_LOG,
  FIX_MODEL,
  temporalConnectionOptions,
} from './config.js';
import { hostedRegistry, publicRegistry, type HostedQueue } from './hosted-registry.js';
import { assertPublicRoleEnvironment, parseWorkerRole } from './worker-role.js';
import { assertLighthouseMatchesLock } from './lib/install-state.js';
import { APP_ID_ENV, APP_KEY_ENV, describeGitHubBoot, resolveGitHubAppForBoot } from './lib/github.js';
import { log } from './lib/logger.js';
import { FIX_KEY_ENV } from './lib/fix-attempt.js';
import { cleanUpFixer } from './activities/fix-attempt.js';
import { longRetryAlarm } from './lib/long-retry.js';
import { clientSource, replayGateMode, runReplayGateAtStart } from './lib/replay-gate.js';
import {
  READINESS_HOLD_ENV,
  Readiness,
  decideStart,
  drainOnStop,
  gateCounts,
  queuePollers,
  readinessHold,
  serveOrRefuse,
  startReadinessListener,
} from './lib/readiness.js';
import { describeBundle, prepareHostedWorkflows, resolveHostedBundle } from './lib/workflow-bundle-files.js';
import {
  createLastFailureGauge,
  temporalLogger,
  installTemporalRuntime,
  sdkMetricsOptions,
  sdkMetricsState,
} from './lib/temporal-logger.js';
import {
  ActivityTracker,
  RECYCLE_IDLE_MS,
  shouldRecycle,
  trackActivityExecution,
} from './lib/recycle-policy.js';
import { describeWorkerFailure, runWorkers } from './lib/worker-run.js';
import { logProcessEnds, readOomKillCount } from './lib/process-log.js';
import { retriedAttemptLog } from './lib/retry-log.js';
import { ensurePublicCheckSchedule } from './lib/public-check-schedule.js';

logProcessEnds();

process.on('unhandledRejection', (reason) => {
  log.error({ reason }, 'unhandled rejection — logged, not fatal (see worker.ts)');
});

async function assertPublishCredentials(): Promise<string> {
  if (!process.env[APP_ID_ENV] || !process.env[APP_KEY_ENV]) {
    throw new Error(
      `${APP_ID_ENV} and ${APP_KEY_ENV} are not both set. The hosted worker serves the scorecard, whose publish and ` +
        'archive legs write to the repository through the GitHub API as an installed GitHub App. Set both in the host\'s ' +
        'environment (on Railway: the service\'s Variables tab) and redeploy.',
    );
  }
  const boot = await resolveGitHubAppForBoot();
  if (!boot.identity) {
    log.warn(
      { appId: boot.appId, reason: boot.unresolvedReason },
      'GitHub did not answer the installation lookup — starting anyway; the first GitHub call resolves it',
    );
  }
  return describeGitHubBoot(boot);
}

function warnIfUnmonitored(): void {
  if (!HEALTHCHECK_BASE) {
    log.warn(
      'STEWARD_HEALTHCHECK_BASE is unset — no run-health signals will be sent, so a failed or ' +
        'bad-shaped nightly scorecard, and a dead worker, will pass unnoticed. Set it in the ' +
        "host's environment (on Railway: the service's Variables tab).",
    );
  }
  if (!METRICS_API_KEY) {
    log.warn(
      'TEMPORAL_METRICS_API_KEY is unset — the nightly run will not sample Temporal Cloud action ' +
        'usage, so a runaway workflow burning actions will pass unnoticed until somebody opens ' +
        "the Cloud usage page. Set it in the host's environment (on Railway: the service's " +
        'Variables tab).',
    );
  }
}

const RECYCLE_CHECK_MS = 30_000;

function watchForRecycle(
  workers: Worker[],
  tracker: ActivityTracker,
): { triggered: Promise<boolean>; stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const triggered = new Promise<boolean>((resolve) => {
    timer = setInterval(() => {
      if (workers.some((worker) => worker.getState() !== 'RUNNING')) return;
      const decision = shouldRecycle(tracker.state(), Date.now());
      if (!decision.recycle) return;
      clearInterval(timer);
      log.info(
        {
          reason: decision.reason,
          idleWindowMs: RECYCLE_IDLE_MS,
          rssBytes: process.memoryUsage().rss,
        },
        'hosted worker recycling: draining, then exiting 0 for a fresh container',
      );
      for (const worker of workers) worker.shutdown();
      resolve(true);
    }, RECYCLE_CHECK_MS);
    timer.unref();
  });
  return {
    triggered,
    stop: () => {
      if (timer) clearInterval(timer);
    },
  };
}

async function main() {
  const role = parseWorkerRole(process.env);
  const isPublic = role === 'public';
  const { mode } = replayGateMode(process.env);
  const hold = readinessHold(process.env);
  const readiness = new Readiness(mode);
  const listener = await startReadinessListener(process.env, readiness);
  const stopDrainOnStop = drainOnStop(readiness);
  if (hold.set) log.warn({ variable: READINESS_HOLD_ENV, matches: hold.matches, reason: hold.reason }, 'readiness hold');
  const lighthouse = assertLighthouseMatchesLock(REPO_ROOT);
  let githubApp = 'none (public role)';
  if (isPublic) {
    assertPublicRoleEnvironment(process.env);
  } else {
    githubApp = await assertPublishCredentials();
  }
  const runtime = installTemporalRuntime(isPublic ? 'public' : 'hosted');
  if (!isPublic) warnIfUnmonitored();

  const connection = await NativeConnection.connect(temporalConnectionOptions());

  const tracker = new ActivityTracker();
  const lastFailure =
    !isPublic && sdkMetricsOptions(process.env, 'hosted') ? createLastFailureGauge(runtime.metricMeter) : undefined;
  const longRetry = isPublic ? undefined : longRetryAlarm(lastFailure);
  const alarmedQueues: string[] = [];

  const entries: HostedQueue[] = isPublic ? [...publicRegistry()] : [...hostedRegistry()];
  const [audit, fast, findings, watch, checks, fix] = entries;
  const queues = () => entries.map((entry) => entry.taskQueue);

  const workflowQueues = entries.filter((entry) => entry.carriesWorkflows).map((entry) => entry.taskQueue);
  readiness.gating();
  const { bundle: hostedBundle, gate } = await prepareHostedWorkflows({
    resolve: () => resolveHostedBundle(isPublic ? 'public' : 'default', process.env, { logger: temporalLogger() }),
    gate: (bundle) =>
      runReplayGateAtStart({
        source: clientSource(new Client({ connection, namespace: NAMESPACE })),
        bundle: bundle.option,
        describeBundle: describeBundle(bundle),
        queues: workflowQueues,
      }),
  });
  const workflowBundle = hostedBundle.option;
  const decision = decideStart({
    mode,
    hold,
    bundleFallback: hostedBundle.fallback,
    bundleReason: hostedBundle.reason,
    gate,
  });
  const counts = gateCounts(gate);
  readiness.record(decision, counts, hostedBundle.sha256);
  const ownQueue = (isPublic ? audit : findings ?? audit).taskQueue;

  const createWorker = (entry: HostedQueue) => {
    if (longRetry) alarmedQueues.push(entry.taskQueue);
    return Worker.create({
      connection,
      namespace: NAMESPACE,
      ...(entry.carriesWorkflows ? { workflowBundle } : {}),
      activities: entry.activities,
      taskQueue: entry.taskQueue,
      maxConcurrentActivityTaskExecutions: entry.maxConcurrentActivityTaskExecutions,
      shutdownGraceTime: '20 seconds',
      shutdownForceTime: '40 seconds',
      ...(entry.maxHeartbeatThrottleInterval ? { maxHeartbeatThrottleInterval: entry.maxHeartbeatThrottleInterval } : {}),
      interceptors: {
        activity: [trackActivityExecution(tracker), ...(longRetry ? [longRetry] : []), retriedAttemptLog()],
      },
    });
  };

  let fixCleanup: string | undefined;
  const { workers } = await serveOrRefuse({
    decision,
    refusal: {
      readiness,
      queue: ownQueue,
      otherPollers: () => queuePollers(connection.workflowService, NAMESPACE, ownQueue),
      close: listener.close,
    },
    startWorkers: async () => {
      const created = [await createWorker(audit), await createWorker(fast)];
      if (findings) created.push(await createWorker(findings));
      if (watch) created.push(await createWorker(watch));
      if (checks) created.push(await createWorker(checks));
      if (fix) {
        fixCleanup = await cleanUpFixer().catch((err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`);
        created.push(await createWorker(fix));
      }
      return created;
    },
  });
  if (findings) {
    void ensurePublicCheckSchedule(
      new Client({ connection, namespace: NAMESPACE }).schedule,
      { input: { origin: PROD_ORIGIN }, taskQueue: findings.taskQueue },
      log,
    );
  }

  const common = {
    role,
    queues: queues(),
    lighthouse,
    namespace: NAMESPACE,
    address: TEMPORAL_ADDRESS,
    service: IS_TEMPORAL_CLOUD ? 'temporal-cloud' : 'local-dev-server',
    activities: Object.keys(audit.activities),
    fastActivities: Object.keys(fast.activities),
    hosted: true,
    longRetryAlarm: alarmedQueues,
    github: githubApp,
    activityConcurrency: audit.maxConcurrentActivityTaskExecutions,
    fastActivityConcurrency: fast.maxConcurrentActivityTaskExecutions,
    sdkMetrics: sdkMetricsState(process.env),
    oomKill: await readOomKillCount(),
    workflowBundle: describeBundle(hostedBundle),
    readiness: {
      port: listener.port ?? 'none',
      ...(listener.reason ? { reason: listener.reason } : {}),
      mode,
      decision: decision.rule,
      ...(hold.set ? { hold: hold.reason } : {}),
    },
    replayGate: counts,
  };
  log.info(
    findings
      ? {
          ...common,
          findingsActivities: Object.keys(findings.activities),
          findingsActivityConcurrency: findings.maxConcurrentActivityTaskExecutions,
          ...(watch ? { watchActivityConcurrency: watch.maxConcurrentActivityTaskExecutions } : {}),
          ...(checks ? { checksActivityConcurrency: checks.maxConcurrentActivityTaskExecutions } : {}),
          fixApiKey: process.env[FIX_KEY_ENV] ? 'yes' : 'no',
          fixModel: FIX_MODEL,
          fixCleanup,
          alerting: HEALTHCHECK_BASE ? 'configured' : 'OFF',
          actionUsage: METRICS_API_KEY ? 'configured' : 'OFF',
        }
      : common,
    WORKER_READY_LOG,
  );

  const { settled, stopAll } = runWorkers(workers);
  const recycle = watchForRecycle(workers, tracker);
  await Promise.race([recycle.triggered, settled]);
  readiness.drain();
  recycle.stop();
  stopAll();
  const failures = await settled;
  if (failures.length > 0) {
    log.error(
      { queues: queues(), failures: failures.map(describeWorkerFailure) },
      'steward hosted worker stopped after every worker settled; at least one failed',
    );
  } else {
    log.info(
      { queues: queues() },
      'steward hosted worker drained and stopped',
    );
  }
  stopDrainOnStop();
  await listener.close();
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((err) => {
  log.error({ err }, 'hosted worker exited');
  process.exit(1);
});
