import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { historyToJSON } from '@temporalio/common/proto-utils';
import { scrubHistory } from './scrub-history.js';
import { ConsultantSession } from './session.js';
import { TASK_QUEUE, caller, startHarness } from '../tests/helpers/env.js';

const [out, variant] = process.argv.slice(2);
if (!out || (variant !== undefined && variant !== '--model-fails')) {
  console.error('usage: record-scripted.ts <output.json> [--model-fails]');
  process.exit(2);
}
const modelFails = variant === '--model-fails';

const h = await startHarness();
try {
  if (modelFails) h.reset({ closeGraceSeconds: 1 });
  const session = await ConsultantSession.start(h.env.client, TASK_QUEUE, 'consultant-scripted-fixture');
  h.script.set([
    { tool: 'ask_user', input: { question: 'Which site should I audit?' } },
    { tool: 'audit_site', input: { url: 'example.com' } },
    { text: 'Publish llms.txt first.' },
  ]);
  await session.ask('Can you check my site?', caller('example.com'));
  h.script.set([{ tool: 'site_facts', input: { topic: 'writing' } }, { text: 'The newest post is about WebMCP.' }]);
  await session.ask('What has Matt written lately?', caller());
  const rejected = Anthropic.APIError.generate(401, undefined, 'invalid x-api-key', new Headers());
  h.script.set([modelFails ? { throws: rejected } : { text: 'Then add agents.md.' }]);
  await session.ask('What next?', caller());
  if (modelFails) await session.handle.result();
  const history = await session.handle.fetchHistory();
  scrubHistory(history);
  fs.writeFileSync(out, historyToJSON(history));
  console.log(`${history.events?.length ?? 0} events written to ${out}`);
} finally {
  await h.stop();
}
