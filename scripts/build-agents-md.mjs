import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS_BUILD_COMMAND, AGENTS_FILE, agentsBlockProblems, agentsBlocks, writeAgentsBlocks } from '../src/lib/agent-lists.mjs';
import { readSiteFacts } from '../src/lib/site-facts.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export function agentsMarkdown(root = ROOT) {
  const path = join(root, AGENTS_FILE);
  const committed = readFileSync(path, 'utf8');
  const blocks = agentsBlocks(readSiteFacts(root));
  return { path, committed, blocks, generated: writeAgentsBlocks(committed, blocks) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { path, committed, blocks, generated } = agentsMarkdown();
  if (process.argv.includes('--check')) {
    const problems = agentsBlockProblems(committed, blocks);
    if (problems.length > 0) {
      console.error(problems.join('\n'));
      process.exit(1);
    }
    console.log(`[agents-md] ${AGENTS_FILE} matches the registry`);
  } else if (generated === committed) {
    console.log(`[agents-md] unchanged ${AGENTS_FILE}`);
  } else {
    writeFileSync(path, generated, 'utf8');
    console.log(`[agents-md] wrote ${AGENTS_FILE}; check its diff, then commit it (${AGENTS_BUILD_COMMAND})`);
  }
}
