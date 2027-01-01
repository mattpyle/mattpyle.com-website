import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { historyToJSON } from '@temporalio/common/proto-utils';
import { scrubHistory } from './scrub-history.js';
import { ConsultantSession } from './session.js';
import { TASK_QUEUE, caller, startHarness } from '../tests/helpers/env.js';

const [out, variant] = process.argv.slice(2);
const VARIANTS = ['--model-fails', '--caller-cancels'];
if (!out || (variant !== undefined && !VARIANTS.includes(variant))) {
  console.error(`usage: record-scripted.ts <output.json> [${VARIANTS.join(' | ')}]`);
  process.exit(2);
}
const modelFails = variant === '--model-fails';
const callerCancels = variant === '--caller-cancels';

const h = await startHarness();
try {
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
  const history = await session.handle.fetchHistory();
  scrubHistory(history);
  fs.writeFileSync(out, historyToJSON(history));
  console.log(`${history.events?.length ?? 0} events written to ${out}`);
} finally {
  await h.stop();
}
