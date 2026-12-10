import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { siteRecords } from '../src/data/site-sections.mjs';
import { siteResources } from '../src/data/site-resources.mjs';
import {
  AGENTS_BUILD_COMMAND,
  CONTENT_STRUCTURE_HEADING,
  RESOURCES_HEADING,
  agentsBlockProblems,
  agentsBlocks,
  llmsPageLines,
  llmsResourceLines,
  lowerFirst,
  writeAgentsBlocks,
} from '../src/lib/agent-lists.mjs';
import { buildDigest } from '../scripts/generate-a2a-digest.mjs';
import { siteFacts } from './helpers/llms-lists.mjs';

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
const agentsMd = read('public/agents.md');
const facts = siteFacts();

const NEW_PAGE = { name: 'Lab', url: '/lab/', summary: 'Experiments in progress.', detail: 'Each one links its write-up.' };
const NEW_RESOURCE = { name: 'Lab feed', path: '/lab/rss.xml', summary: 'RSS 2.0 feed of the lab.' };

test('public/agents.md matches the registry; run npm run agents:build when this fails', () => {
  const problems = agentsBlockProblems(agentsMd, agentsBlocks(facts));
  assert.deepEqual(problems, [], `\n${problems.join('\n')}`);
});

test('a page and a resource added to the registry appear in llms.txt and agents.md with no edit to either', () => {
  const records = [...siteRecords(''), NEW_PAGE];
  const resources = [...siteResources('', facts), NEW_RESOURCE];

  assert.ok(llmsPageLines('', records).includes('- [Lab](/lab/): experiments in progress.'));
  assert.ok(llmsResourceLines('', facts, resources).includes('- [Lab feed](/lab/rss.xml): RSS 2.0 feed of the lab.'));

  const rebuilt = writeAgentsBlocks(agentsMd, agentsBlocks(facts, { records, resources }));
  assert.ok(rebuilt.includes('- `/lab` — "Lab": experiments in progress. Each one links its write-up.\n'));
  assert.ok(rebuilt.includes('- `/lab/rss.xml` — RSS 2.0 feed of the lab.\n'));
  assert.match(agentsBlockProblems(agentsMd, agentsBlocks(facts, { records, resources })).join('\n'), /is stale.*npm run agents:build/);
});

test('writing the blocks changes nothing outside the two generated sections', () => {
  const outside = (markdown) =>
    markdown
      .split(/\n(?=## )/)
      .filter((section) => !section.startsWith(CONTENT_STRUCTURE_HEADING) && !section.startsWith(RESOURCES_HEADING))
      .join('\n');
  const records = [...siteRecords(''), NEW_PAGE];
  assert.equal(outside(writeAgentsBlocks(agentsMd, agentsBlocks(facts, { records }))), outside(agentsMd));
});

test('prose a person adds inside a generated section fails and says where such prose belongs', () => {
  const prose = 'Every page here is also served as Markdown.';
  const edited = agentsMd.replace(`${RESOURCES_HEADING}\n\n`, `${RESOURCES_HEADING}\n\n${prose}\n`);
  assert.notEqual(edited, agentsMd);
  const message = agentsBlockProblems(edited, agentsBlocks(facts)).join('\n');
  assert.match(message, /the whole section is generated from the registry/);
  assert.ok(message.includes(JSON.stringify(prose)), 'the message quotes the added line');
  assert.match(message, /src\/data\/site-sections\.mjs/);
  assert.match(message, /src\/data\/site-resources\.mjs/);
  assert.match(message, /a section of agents\.md that is not generated/);
  assert.ok(message.includes(AGENTS_BUILD_COMMAND));
});

test('each file omits its own entry, and the digest lists every resource with a URL', () => {
  const llms = llmsResourceLines('', facts);
  const agents = agentsBlocks(facts)[1].lines;
  assert.ok(!llms.some((line) => line.includes('(/llms.txt)')), 'llms.txt lists itself');
  assert.ok(llms.some((line) => line.includes('(/agents.md)')), 'llms.txt omits agents.md');
  assert.ok(llms.every((line) => /^\s*- \[[^\]]+\]\(/.test(line)), 'every llms.txt resource line leads with a link, as llmstxt.org requires');
  assert.ok(agents.some((line) => line.startsWith('- DNS discovery (DNS-AID):')), 'agents.md omits the resource with no URL');
  assert.ok(!agents.some((line) => line.startsWith('- `/agents.md`')), 'agents.md lists itself');
  assert.ok(agents.some((line) => line.startsWith('- `/llms.txt`')), 'agents.md omits llms.txt');

  const urls = buildDigest().surfaces.map((surface) => surface.url);
  for (const record of siteResources('https://www.mattpyle.com', facts)) {
    if (record.path === null) continue;
    assert.ok(urls.includes(`https://www.mattpyle.com${record.path}`), `the digest omits ${record.name}`);
  }
});

test('the digest and the WebMCP index carry the summary and not the detail', () => {
  for (const entry of [...buildDigest().site.sections, ...buildDigest().site.pages]) {
    assert.deepEqual(Object.keys(entry), ['name', 'url', 'summary']);
  }
});

test('no count is typed in the registry', () => {
  const typed = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:\w+\s+)?(?:tools|skills|entries|read|write)\b/gi;
  for (const path of ['src/data/site-sections.mjs', 'src/data/site-resources.mjs']) {
    const found = read(path).match(typed) ?? [];
    assert.deepEqual(found, [], `${path} types a count; compute it from its source with countWord()`);
  }
});

test('lowerFirst lowers an ordinary first word and keeps an acronym or a name with capitals', () => {
  assert.equal(lowerFirst('All writing.'), 'all writing.');
  assert.equal(lowerFirst('A form'), 'a form');
  assert.equal(lowerFirst('RSS 2.0 feed'), 'RSS 2.0 feed');
  assert.equal(lowerFirst('DNSSEC-signed'), 'DNSSEC-signed');
  assert.equal(lowerFirst('WebMCP tools'), 'WebMCP tools');
});
