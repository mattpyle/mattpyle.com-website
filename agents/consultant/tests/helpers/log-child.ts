import { configureLogging, type Logger } from '@strands-agents/sdk';
import { Runtime } from '@temporalio/worker';
import { catchUncaughtAndStrands, installRuntimeLogger, log } from '../../src/logging.js';

const strands = await import(
  new URL('./logging/logger.js', import.meta.resolve('@strands-agents/sdk')).href
) as { logger: Logger; configureLogging: typeof configureLogging };

catchUncaughtAndStrands();
installRuntimeLogger();

if (process.argv[2] === 'throw') {
  throw new Error(`boom ${process.env.ANTHROPIC_API_KEY}`);
}
if (process.argv[2] === 'reject') {
  void Promise.reject(new Error('lost'));
} else {
  const sdk = Runtime.instance().logger;
  sdk.debug('a debug line');
  sdk.info('an info line', { sdkComponent: 'worker', state: 'DRAINING' });
  sdk.warn('a warn line', { level: 'info', attempts: 2n });
  sdk.error('an error line', { error: new Error('broke', { cause: new Error(`key ${process.env.TEMPORAL_API_KEY}`) }) });
  strands.logger.warn('model %s is old', 'x');
  strands.logger.error('two\nlines');
  log('info', 'the worker itself');
  await Runtime.instance().shutdown();
}
