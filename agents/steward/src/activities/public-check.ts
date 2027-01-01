import { Context } from '@temporalio/activity';
import { publicCheckQuestion, type PublicCheckInput, type SentQuestion } from '../lib/public-check.js';
import { answerIn, askConsultant, auditOverMcp, readConsultant, type CallLimits } from '../lib/public-check-client.js';

const ANSWER_MARGIN_MS = 2_000;

function activityLimits(): CallLimits {
  const { cancellationSignal, info } = Context.current();
  return { signal: cancellationSignal, timeoutMs: info.startToCloseTimeoutMs - ANSWER_MARGIN_MS };
}

export async function sendConsultantQuestion({ origin }: PublicCheckInput): Promise<SentQuestion> {
  const { workflowExecution, activityId } = Context.current().info;
  const question = { origin, question: publicCheckQuestion(origin), messageId: `${workflowExecution?.runId}:${activityId}` };
  const { taskId } = await askConsultant(question, activityLimits());
  return { taskId, expectsPlan: true };
}

export async function readConsultantTask(input: PublicCheckInput & SentQuestion): Promise<{ answerChars: number }> {
  const reading = await readConsultant(input, activityLimits());
  return { answerChars: answerIn(reading, input.expectsPlan === true ? input.origin : undefined).length };
}

export async function runPublicFastAudit({ origin }: PublicCheckInput): Promise<{ path: string }> {
  return auditOverMcp(origin, activityLimits());
}
