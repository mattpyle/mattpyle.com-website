import { after } from 'node:test';
import assert from 'node:assert/strict';
import type { HistoryAndWorkflowId } from '@temporalio/client';
import { Worker, type ReplayResult } from '@temporalio/worker';
import { loadHistory } from '../../scripts/fixture-table.js';
import { fixtureWorkflowId } from './fixture-workflow-ids.js';
import { workflowBundle } from './workflow-bundle.js';

type History = ReturnType<typeof loadHistory>;

export const REPLAY_LIMIT_MS = 20_000;

interface RunningWorker {
  replay(next: HistoryAndWorkflowId): Promise<IteratorResult<ReplayResult>>;
  close(): Promise<void>;
  stopWithoutAnswer(): void;
}

async function startWorker(): Promise<RunningWorker> {
  let running: Worker | undefined;
  class StoppableReplayWorker extends Worker {
    override run(): Promise<void> {
      running = this;
      return super.run();
    }
  }
  let queue!: ReadableStreamDefaultController<HistoryAndWorkflowId>;
  const histories = new ReadableStream<HistoryAndWorkflowId>({ start: (controller) => void (queue = controller) });
  const results = StoppableReplayWorker.runReplayHistories({ workflowBundle: await workflowBundle() }, histories);
  return {
    replay(next) {
      queue.enqueue(next);
      return results.next();
    },
    async close() {
      await results.return?.();
    },
    stopWithoutAnswer() {
      if (running?.getState() === 'RUNNING') running.shutdown();
    },
  };
}

function recordedRunId(file: string, history: History): string {
  const runId = history.events?.[0]?.workflowExecutionStartedEventAttributes?.originalExecutionRunId;
  assert.ok(runId, `${file} does not start with a WorkflowExecutionStarted event that holds a run ID`);
  return runId;
}

export class SharedReplay {
  private worker: Promise<RunningWorker> | undefined;

  async replay(file: string, history: History = loadHistory(file), limitMs = REPLAY_LIMIT_MS): Promise<void> {
    const runId = recordedRunId(file, history);
    this.worker ??= startWorker();
    const worker = await this.worker;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the replay of ${file} gave no answer within ${limitMs} ms`)), limitMs);
    });
    let result: IteratorResult<ReplayResult>;
    try {
      result = await Promise.race([worker.replay({ history, workflowId: fixtureWorkflowId(file) }), limit]);
      assert.ok(!result.done, `the replay worker ended before it answered for ${file}`);
    } catch (err) {
      this.worker = undefined;
      worker.stopWithoutAnswer();
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (result.value.error) throw result.value.error;
    assert.equal(result.value.runId, runId, `the answer is for the run in ${file}`);
  }

  async close(): Promise<void> {
    const worker = await this.worker;
    this.worker = undefined;
    await worker?.close();
  }
}

const shared = new SharedReplay();
after(() => shared.close());

export function replayFixture(file: string, history?: History): Promise<void> {
  return shared.replay(file, history);
}
