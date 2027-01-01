import { AfterToolsEvent, BeforeToolsEvent } from '@strands-agents/sdk';
import { z } from 'zod';
import { ApplicationFailure, defineQuery, isCancellation, proxyActivities, proxyLocalActivities, setHandler, sleep, workflowInfo, type ActivityOptions } from '@temporalio/workflow';
import {
  TextMessage,
  TextReply,
  ToolApprovalPolicy,
  defineAgent,
  handler,
  tool,
} from '@temporalio/agent-kit';
import { asStrandsTool, kitStrandsAgent } from '@temporalio/agent-kit/ai-sdks/strands-agents';
import type { ConsultantActivities } from './activities.js';
import {
  DEFAULT_CAPS,
  capReached,
  modelCallsPerTurn,
  newSession,
  tokensLeft,
  withReply,
  type EndReason,
  type Session,
} from './caps.js';
import { NON_RETRYABLE_MODEL_ERRORS, failedInAnActivity } from './failures.js';
import { AGENT_NAME, MODEL, SESSION_QUERY } from './names.js';
import { reportFrom, type Report } from './plan.js';
import { SYSTEM_PROMPT } from './system-prompt.js';
import {
  ReportInput,
  ReportResult,
  SiteFactsInput,
  SiteFactsResult,
  ToolResult,
  UrlInput,
  refused,
  type AuditView,
  type Refusal,
  type SitePlan,
} from './tools.js';

export { AGENT_NAME, MODEL, SESSION_QUERY };
export const sessionQuery = defineQuery<Session>(SESSION_QUERY);

// platform: the harness heartbeats per chunk only when a heartbeat timeout is set, so a dead worker's model call retries in seconds.
export const MODEL_ACTIVITY_OPTIONS: ActivityOptions = {
  startToCloseTimeout: '5 minutes',
  scheduleToCloseTimeout: '10 minutes',
  heartbeatTimeout: '20 seconds',
  retry: { nonRetryableErrorTypes: NON_RETRYABLE_MODEL_ERRORS },
};

const settings = proxyLocalActivities<ConsultantActivities>({ startToCloseTimeout: '10 seconds' });
const fast = proxyActivities<ConsultantActivities>({
  startToCloseTimeout: '90 seconds',
  retry: { maximumAttempts: 2 },
});
const auditing = proxyActivities<ConsultantActivities>({
  startToCloseTimeout: '90 seconds',
  heartbeatTimeout: '15 seconds',
  retry: { maximumAttempts: 2 },
});
const deepStart = proxyActivities<ConsultantActivities>({
  startToCloseTimeout: '60 seconds',
  heartbeatTimeout: '30 seconds',
  retry: { maximumAttempts: 3 },
});
const deepAwait = proxyActivities<ConsultantActivities>({
  startToCloseTimeout: '20 minutes',
  scheduleToCloseTimeout: '35 minutes',
  heartbeatTimeout: '30 seconds',
});
const control = proxyActivities<ConsultantActivities>({ startToCloseTimeout: '30 seconds' });

// platform: the harness hands a Strands MaxTokensError to workflow code as an ApplicationFailure.
const isMaxTokens = (err: unknown) =>
  err instanceof ApplicationFailure ? err.type === 'MaxTokensError' : (err as Error | null)?.name === 'MaxTokensError';

const TOO_LONG_TEXT =
  'My answer ran past its length limit, so I stopped. Ask again for a shorter answer or one part of it.';

const UNAVAILABLE_TEXT = "Steward can't answer right now. Please try again later.";

// platform: a timer nobody awaits rejects when the workflow is cancelled, and an unhandled rejection fails every workflow task from then on.
const unlessCancelled = (err: unknown) => {
  if (!isCancellation(err)) throw err;
};

const ENDED_TEXT = (reason: EndReason) =>
  `This session has ended (${reason}). Start a new session to continue.`;

export const AuditConsultant = defineAgent({
  name: AGENT_NAME,
  approvalPolicyDefault: ToolApprovalPolicy.allowInherentlySafe(),
  closeAfterIdleDefault: `${DEFAULT_CAPS.idleSeconds} seconds`,
  handlers: {
    ask: handler({
      description: "Ask the audit consultant about a website's readiness for AI agents.",
      input: TextMessage,
      output: TextReply,
    }),
  },
  create: ({ runner }) => {
    let session = newSession(DEFAULT_CAPS);
    setHandler(sessionQuery, () => session);
    let turn: { audits: AuditView[]; toolsInMessage: number; report: Report | null } = { audits: [], toolsInMessage: 0, report: null };

    const end = (reason: EndReason) => {
      const closing = session.ended !== null;
      if (closing && reason !== 'model:unavailable') return;
      session = { ...session, ended: { reason, turn: session.turns } };
      if (closing) return;
      void sleep(session.caps.closeGraceSeconds * 1000)
        .then(() => control.consultantCloseSession({ workflowId: workflowInfo().workflowId }))
        .catch(unlessCancelled);
    };

    const answered = (text: string, plans?: SitePlan[]) => {
      if (!runner.closed) session = withReply(session, text, plans);
      return { text };
    };

    const admitToolCall = (): Refusal | null => {
      if (session.ended) return refused('session_ended');
      session.toolCallsThisTurn += 1;
      return session.toolCallsThisTurn > session.caps.toolCallsPerTurn ? refused('cap:tool_calls') : null;
    };

    const audited = (result: ToolResult): ToolResult => {
      if (result.status === 'complete') turn.audits.push(result);
      return result;
    };

    const auditSite = tool({
      name: 'audit_site',
      description:
        'Run a fast agent-readiness audit of one website, without a browser. Returns check ids, ' +
        'statuses, severities and counts. Takes seconds.',
      inputSchema: UrlInput,
      outputSchema: ToolResult,
      inherentlySafe: true,
      execute: async ({ url }) => {
        const gate = admitToolCall();
        if (gate) return gate;
        if (session.fastAudits >= (session.caps.fastAudits ?? Infinity)) return refused('cap:fast_audits');
        session.fastAudits += 1;
        return audited(await auditing.consultantFastAudit({ url }));
      },
    });

    const deepAudit = tool({
      name: 'deep_audit',
      description:
        'Run a deep audit of one website: everything audit_site checks, plus pages rendered in a ' +
        'real browser with Lighthouse and axe scores. Takes minutes. Needs the caller to approve it.',
      inputSchema: UrlInput,
      outputSchema: ToolResult,
      execute: async ({ url }) => {
        const gate = admitToolCall();
        if (gate) return gate;
        if (session.deepAudits >= session.caps.deepAudits) return refused('cap:deep_audits');
        session.deepAudits += 1;
        const handle = await deepStart.consultantStartDeepAudit({ url });
        if ('status' in handle) return handle;
        return audited(await deepAwait.consultantAwaitDeepAudit(handle));
      },
    });

    const siteFacts = tool({
      name: 'site_facts',
      description:
        "Read mattpyle.com's own published facts: who it belongs to and its sections, its newest " +
        'writing, projects or changelog entries, or the ways an AI agent can use it. Use it for a question about mattpyle.com itself.',
      inputSchema: SiteFactsInput,
      outputSchema: SiteFactsResult,
      inherentlySafe: true,
      execute: async ({ topic }) => admitToolCall() ?? fast.consultantSiteFacts({ topic }),
    });

    const askUser = tool({
      name: 'ask_user',
      description: 'Ask the caller one question and wait for the answer.',
      inputSchema: z.object({ question: z.string().min(1).max(500) }),
      outputSchema: z.string().max(4000),
      inherentlySafe: true,
    });

    const reportAudit = tool({
      name: 'report_audit',
      description:
        'Send the caller your finished answer about an audit and end your turn. The caller reads the summary, ' +
        'then the fixes as a numbered list, and a program gets the fixes as data. Call it once, on its own, ' +
        'when every audit result is in.',
      inputSchema: ReportInput,
      outputSchema: ReportResult,
      inherentlySafe: true,
      execute: async (input) => {
        if (turn.toolsInMessage > 1) return { status: 'refused' as const, reason: 'call_it_alone' as const, failedChecks: [] };
        const report = reportFrom(input, turn.audits);
        if ('status' in report) return report;
        turn.report = report;
        return { status: 'sent' as const };
      },
    });

    const agent = kitStrandsAgent(runner, {
      model: MODEL,
      activityOptions: MODEL_ACTIVITY_OPTIONS,
      // platform: each batch of streamed text is one signal, and one workflow execution takes about 10,000.
      streamingBatchInterval: '1 second',
      systemPrompt: SYSTEM_PROMPT,
      tools: [auditSite, deepAudit, siteFacts, askUser, reportAudit].map((t) => asStrandsTool(runner, t)),
      printer: false,
      // platform: Sonnet refuses a thinking block once earlier messages are trimmed, and Strands trims past 40 by default.
      contextManager: false,
    });
    agent.addHook(BeforeToolsEvent, (event) => {
      turn.toolsInMessage = event.message.content.filter((block) => block.type === 'toolUseBlock').length;
    });
    agent.addHook(AfterToolsEvent, (event) => {
      if (turn.report) event.endTurn = turn.report.text;
    });

    return {
      async setup() {
        session = newSession(await settings.consultantSettings());
        runner.setApprovalPolicy(ToolApprovalPolicy.allowInherentlySafe());
        const lifetimeMs = session.caps.lifetimeSeconds * 1000;
        void sleep(lifetimeMs)
          .then(() => end('cap:lifetime'))
          .catch(unlessCancelled);
      },

      async ask({ text }) {
        if (session.ended) return { text: ENDED_TEXT(session.ended.reason) };
        session.turns += 1;
        session.toolCallsThisTurn = 0;
        turn = { audits: [], toolsInMessage: 0, report: null };
        const before = agent.messages.length;
        let result;
        try {
          result = await agent.invoke(text, {
            limits: { turns: modelCallsPerTurn(session.caps), totalTokens: tokensLeft(session) },
          });
        } catch (err) {
          const tooLong = isMaxTokens(err);
          if (!tooLong && !failedInAnActivity(err)) throw err;
          // platform: Strands leaves a failed turn half-written in the conversation, so it is rolled back.
          agent.messages.splice(before);
          if (!tooLong) {
            end('model:unavailable');
            return answered(UNAVAILABLE_TEXT);
          }
          // platform: Strands reports no usage for a MaxTokensError, so the output limit is charged.
          session = { ...session, unmeteredTokens: session.unmeteredTokens + session.caps.maxOutputTokens };
          session.totalTokens += session.caps.maxOutputTokens;
          const reason = capReached(session, undefined);
          if (reason) end(reason);
          return answered(TOO_LONG_TEXT);
        }
        const usage = result.metrics?.accumulatedUsage;
        if (usage) {
          session.totalTokens = usage.totalTokens + session.unmeteredTokens;
          session.outputTokens = usage.outputTokens;
          session.cacheReadTokens = usage.cacheReadInputTokens ?? 0;
        }
        const reply = result.lastMessage.content
          .flatMap((block) => (block.type === 'textBlock' ? [block.text] : []))
          .join('');
        const reason = capReached(session, result.stopReason);
        if (reason) end(reason);
        return answered(reply || (reason ? ENDED_TEXT(reason) : ''), turn.report?.plans);
      },
    };
  },
});
