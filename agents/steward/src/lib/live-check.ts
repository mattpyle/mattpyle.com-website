import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApplicationFailure } from '@temporalio/common';
import { stripControlChars } from './agent-audit/result.js';
import { SIGNING_KEY_ENV } from './agent-audit/request-signing.js';
import { AUDIT_START_TO_CLOSE_MS, POLL_START_TO_CLOSE_MS, SEND_START_TO_CLOSE_MS, publicCheckQuestion } from './public-check.js';
import {
  REFUSED_BY_LIMIT,
  answerIn,
  askConsultant,
  auditOverMcp,
  isAsking,
  readConsultant,
  type ConsultantReading,
} from './public-check-client.js';

export const PASSED = 0;
export const FAILED = 1;
export const NOT_TESTED = 2;

export interface LiveCheck {
  origin: string;
  ask?: string;
  signed: boolean;
  print: (line: string) => void;
  pollMs?: number;
  waitMs?: number;
}

interface Answered {
  taskId: string;
  reading: ConsultantReading;
  answer: string;
}

const MAY_PASS = new Set(['NotFinished', 'Unreachable', 'ConsultantError']);

const typeOf = (err: unknown) => (err instanceof ApplicationFailure ? (err.type ?? '') : '');

const printable = (text: string) => text.split('\n').map(stripControlChars).join('\n');

async function consult(check: LiveCheck, question: string, planFor?: string): Promise<Answered> {
  const { origin, pollMs = 2_000, waitMs = 5 * 60_000 } = check;
  const { taskId } = await askConsultant({ origin, question, messageId: randomUUID() }, { timeoutMs: SEND_START_TO_CLOSE_MS });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const reading = await readConsultant({ origin, taskId }, { timeoutMs: POLL_START_TO_CLOSE_MS });
      const answer = check.ask !== undefined && isAsking(reading) ? reading.said : answerIn(reading, planFor);
      return { taskId, reading, answer };
    } catch (err) {
      if (!MAY_PASS.has(typeOf(err)) || Date.now() + pollMs > deadline) throw err;
    }
    await sleep(pollMs);
  }
}

async function timed(check: LiveCheck, name: string, run: () => Promise<string>): Promise<number> {
  const startedAt = Date.now();
  const report = (verdict: string, detail: string) =>
    check.print(printable(`${name} ${verdict} in ${((Date.now() - startedAt) / 1_000).toFixed(1)} s: ${detail}`));
  try {
    report('passed', await run());
    return PASSED;
  } catch (err) {
    const notTested = REFUSED_BY_LIMIT.has(typeOf(err));
    report(notTested ? 'was not tested' : 'failed', err instanceof Error ? err.message : String(err));
    return notTested ? NOT_TESTED : FAILED;
  }
}

export async function runLiveCheck(check: LiveCheck): Promise<number> {
  const { origin, ask, print } = check;
  if (!check.signed) {
    print(`${SIGNING_KEY_ENV} is not set or not usable, so this would spend the visitors' allowance. Nothing was sent.`);
    return NOT_TESTED;
  }
  if (ask !== undefined) {
    return timed(check, 'consultant', async () => {
      const { taskId, reading, answer } = await consult(check, ask);
      print(printable(`${answer}\n`));
      const plans = reading.plans.map((plan) => `a ${plan.audit} audit of ${plan.site} with ${plan.fixes?.length ?? 0} fixes`);
      return `${isAsking(reading) ? 'it asked a question' : 'it answered'}, task ${taskId}${plans.length > 0 ? `, ${plans.join(', ')}` : ''}`;
    });
  }
  const outcomes = await Promise.all([
    timed(check, 'consultant', async () => {
      const { taskId, answer } = await consult(check, publicCheckQuestion(origin), origin);
      return `answered with ${answer.length} characters and the plan from its audit, task ${taskId}`;
    }),
    timed(check, 'audit', async () => `ran on the ${(await auditOverMcp(origin, { timeoutMs: AUDIT_START_TO_CLOSE_MS })).path} path`),
  ]);
  return outcomes.includes(FAILED) ? FAILED : Math.max(...outcomes);
}
