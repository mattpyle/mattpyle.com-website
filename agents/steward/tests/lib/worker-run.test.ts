import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { State } from '@temporalio/worker';
import { describeWorkerFailure, runWorkers, type RunnableWorker } from '../../src/lib/worker-run.js';

class FakeWorker implements RunnableWorker {
  state: State = 'INITIALIZED';
  shutdowns = 0;
  private finish: () => void = () => undefined;
  private fail: (err: Error) => void = () => undefined;

  run(): Promise<void> {
    this.state = 'RUNNING';
    return new Promise<void>((resolve, reject) => {
      this.finish = () => {
        this.state = 'STOPPED';
        resolve();
      };
      this.fail = (err) => {
        this.state = 'FAILED';
        reject(err);
      };
    });
  }

  getState(): State {
    return this.state;
  }

  shutdown(): void {
    this.shutdowns++;
    this.state = 'STOPPING';
  }

  drain(): void {
    this.finish();
  }

  crash(err: Error): void {
    this.fail(err);
  }
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('a worker that rejects stops the others, and the run settles only when the last one has drained', async () => {
  const failing = new FakeWorker();
  const draining = new FakeWorker();
  const { settled } = runWorkers([failing, draining]);
  let done = false;
  void settled.then(() => {
    done = true;
  });

  failing.crash(new Error('poller failed'));
  await turn();
  assert.equal(draining.shutdowns, 1, 'the other worker is asked to shut down');
  assert.equal(done, false, 'the run waits for the worker still draining');

  draining.drain();
  const failures = await settled;
  assert.equal(failures.length, 1);
  assert.equal(describeWorkerFailure(failures[0]), 'Error: poller failed');
});

test('workers that all drain settle with no failure', async () => {
  const workers = [new FakeWorker(), new FakeWorker()];
  const { settled, stopAll } = runWorkers(workers);
  stopAll();
  assert.deepEqual(
    workers.map((each) => each.shutdowns),
    [1, 1],
  );
  for (const each of workers) each.drain();
  assert.deepEqual(await settled, []);
});

test('stopAll leaves a worker that is no longer running alone', async () => {
  const stopped = new FakeWorker();
  const running = new FakeWorker();
  const { settled, stopAll } = runWorkers([stopped, running]);
  stopped.drain();
  stopAll();
  assert.equal(stopped.shutdowns, 0);
  assert.equal(running.shutdowns, 1);
  running.drain();
  assert.deepEqual(await settled, []);
});

test('a failure that is not an Error is described as text', () => {
  assert.equal(describeWorkerFailure('gone'), 'gone');
});
