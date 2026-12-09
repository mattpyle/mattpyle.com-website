import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities/index.js';
import {
  IS_TEMPORAL_CLOUD,
  NAMESPACE,
  LOCAL_WORKER_QUEUES,
  REPO_ROOT,
  TEMPORAL_ADDRESS,
  SITE_DIR,
  WORKER_READY_LOG,
  temporalConnectionOptions,
} from './config.js';
import { APP_ID_ENV, APP_KEY_ENV } from './lib/github.js';
import { assertLighthouseMatchesLock } from './lib/install-state.js';
import { log } from './lib/logger.js';
import { installTemporalRuntime, sdkMetricsState } from './lib/temporal-logger.js';

const workflowsPath = fileURLToPath(new URL('./workflows/index.ts', import.meta.url));

process.on('unhandledRejection', (reason) => {
  log.error({ reason }, 'unhandled rejection — logged, not fatal (see worker.ts)');
});

function warnIfNoGitHubApp(): void {
  const missing = [APP_ID_ENV, APP_KEY_ENV].filter((name) => !process.env[name]);
  if (missing.length === 0) return;
  log.warn(
    `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} unset — any step that writes to GitHub ` +
      '(the publish leg, the scorecard archive, the findings store) will fail with an AuthError. ' +
      'Set both in agents/steward/.env to publish from this machine.',
  );
}

async function main() {
  const lighthouse = assertLighthouseMatchesLock(REPO_ROOT);
  warnIfNoGitHubApp();
  installTemporalRuntime('local');
  const connection = await NativeConnection.connect(temporalConnectionOptions());

  const common = { connection, namespace: NAMESPACE, workflowsPath, activities };

  const workers = await Promise.all(LOCAL_WORKER_QUEUES.map((taskQueue) => Worker.create({ ...common, taskQueue })));

  log.info(
    {
      queues: LOCAL_WORKER_QUEUES,
      lighthouse,
      namespace: NAMESPACE,
      address: TEMPORAL_ADDRESS,
      service: IS_TEMPORAL_CLOUD ? 'temporal-cloud' : 'local-dev-server',
      siteDir: SITE_DIR,
      sdkMetrics: sdkMetricsState(process.env),
    },
    WORKER_READY_LOG,
  );

  await Promise.all(workers.map((w) => w.run()));
}

main().catch((err) => {
  log.error({ err }, 'worker exited');
  process.exit(1);
});
