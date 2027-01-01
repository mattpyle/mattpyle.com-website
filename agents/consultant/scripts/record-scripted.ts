import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { historyToJSON } from '@temporalio/common/proto-utils';
import { scrubHistory } from './scrub-history.js';
import { ConsultantSession } from './session.js';
import { TASK_QUEUE, caller, startHarness } from '../tests/helpers/env.js';
import type { Step } from '../tests/helpers/scripted-model.js';

const [out, variant] = process.argv.slice(2);
const VARIANTS = ['--model-fails', '--caller-cancels', '--tool-cap', '--reports-plan', '--audit-cap', '--turn-cap', '--token-cap', '--lifetime-cap', '--closed-mid-turn', '--output-limit'];
if (!out || (variant !== undefined && !VARIANTS.includes(variant))) {
  console.error(`usage: record-scripted.ts <output.json> [${VARIANTS.join(' | ')}]`);
  process.exit(2);
}
const modelFails = variant === '--model-fails';
const callerCancels = variant === '--caller-cancels';

const h = await startHarness();

const audit = { tool: 'audit_site', input: { url: 'example.com' } };

async function toolCap() {
  h.reset({ closeGraceSeconds: 1 });
  h.script.set(Array.from({ length: 10 }, () => audit));
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture');
  await session.ask('Audit it until you are stopped', caller());
  await session.handle.result();
  return session;
}

async function auditCap() {
  h.reset({ fastAudits: 1 });
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture');
  h.script.set([audit, audit, { text: 'One audit was enough.' }]);
  await session.ask('Audit it twice', caller());
  h.script.set([audit, { text: 'I may not audit again in this session.' }]);
  await session.ask('And once more', caller());
  return session;
}

async function reportsPlan() {
  const report = (check: string) => ({
    tool: 'report_audit',
    input: {
      summary: 'Start with llms.txt.',
      plans: [{ site: 'https://example.com', fixes: [{ check, fix: 'Publish an llms.txt.', why: 'Agents read it first.' }] }],
    },
  });
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture');
  h.script.set([audit, report('not-a-check'), report('llms-txt')]);
  await session.ask('What should I fix on example.com?', caller());
  h.script.set([{ text: 'Because agents read it first.' }]);
  await session.ask('Why that one?', caller());
  return session;
}

async function closesAfter(caps: Parameters<typeof h.reset>[0], steps: Step[], questions: string[]) {
  h.reset({ closeGraceSeconds: 1, ...caps });
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture');
  h.script.set(steps);
  for (const question of questions) await session.ask(question, caller());
  await session.handle.result();
  return session;
}

const turnCap = () =>
  closesAfter({ turns: 2, closeGraceSeconds: 5 }, [audit, { text: 'Publish llms.txt first.' }, { text: 'Then add agents.md.' }], [
    'Check example.com',
    'What next?',
    'And after that?',
  ]);

const tokenCap = () =>
  closesAfter({ tokens: 300 }, [audit, { text: 'Publish llms.txt first.', usage: { inputTokens: 150, outputTokens: 60 } }], ['Check example.com']);

const lifetimeCap = () =>
  closesAfter({ lifetimeSeconds: 5 }, [audit, { text: 'Publish llms.txt first.' }], ['Check example.com']);

const outputLimit = () =>
  closesAfter(
    { maxOutputTokens: 100, tokens: 300 },
    [{ text: 'Too long', stopReason: 'maxTokens' }, { text: 'Publish llms.txt first.', usage: { inputTokens: 40, outputTokens: 20 } }, { text: 'Too long', stopReason: 'maxTokens' }, { text: 'Too long', stopReason: 'maxTokens' }],
    ['Tell me everything', 'In one line, then', 'Everything again', 'And once more'],
  );

async function closedMidTurn() {
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture');
  h.script.set([audit, { text: 'Publish llms.txt first.' }]);
  await session.ask('Check example.com', caller());
  h.script.set([{ tool: 'ask_user', input: { question: 'Which site next?' } }]);
  await session.handle.executeUpdate('send_agent_message', { args: [{ type: 'ask', payload: { text: 'Check another' } }] });
  while ((await session.status()).pending_callbacks.length === 0) await new Promise((r) => setTimeout(r, 50));
  await session.handle.signal('close');
  await session.handle.result();
  return session;
}

async function threeTurns() {
  if (modelFails) h.reset({ closeGraceSeconds: 1 });
  h.script.set([
    { tool: 'ask_user', input: { question: 'Which site should I audit?' } },
    { tool: 'audit_site', input: { url: 'example.com' } },
    { text: 'Publish llms.txt first.' },
  ]);
  const first = 'Can you check my site?';
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture', callerCancels ? first : undefined);
  if (callerCancels) await session.settle(1, caller('example.com'));
  else await session.ask(first, caller('example.com'));
  h.script.set([{ tool: 'site_facts', input: { topic: 'writing' } }, { text: 'The newest post is about WebMCP.' }]);
  await session.ask('What has Matt written lately?', caller());
  if (callerCancels) {
    h.script.set([{ tool: 'deep_audit', input: { url: 'example.com' } }, { text: 'The deep audit is read.' }]);
    await session.ask('Run a deep audit of it', caller());
  }
  const rejected = Anthropic.APIError.generate(401, undefined, 'invalid x-api-key', new Headers());
  h.script.set([modelFails ? { throws: rejected } : { text: 'Then add agents.md.', delayMs: callerCancels ? 5_000 : 0 }]);
  const last = session.ask('What next?', caller()).catch((err: unknown) => {
    if (!callerCancels) throw err;
  });
  if (callerCancels) {
    while (h.script.calls === 0) await new Promise((r) => setTimeout(r, 50));
    await session.handle.cancel();
    await session.handle.result().catch(() => undefined);
  }
  await last;
  if (modelFails) await session.handle.result();
  return session;
}

try {
  const byVariant: Record<string, () => Promise<ConsultantSession>> = {
    '--tool-cap': toolCap,
    '--reports-plan': reportsPlan,
    '--audit-cap': auditCap,
    '--turn-cap': turnCap,
    '--token-cap': tokenCap,
    '--lifetime-cap': lifetimeCap,
    '--closed-mid-turn': closedMidTurn,
    '--output-limit': outputLimit,
  };
  const session = await (byVariant[variant ?? ''] ?? threeTurns)();
  const history = await session.handle.fetchHistory();
  scrubHistory(history);
  fs.writeFileSync(out, historyToJSON(history));
  console.log(`${history.events?.length ?? 0} events written to ${out}`);
} finally {
  await h.stop();
}
