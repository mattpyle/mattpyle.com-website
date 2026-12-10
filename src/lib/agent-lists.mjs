import { siteRecords } from '../data/site-sections.mjs';
import { siteResources } from '../data/site-resources.mjs';

export const LLMS_PATH = '/llms.txt';
export const AGENTS_PATH = '/agents.md';
export const AGENTS_FILE = 'public/agents.md';
export const AGENTS_BUILD_COMMAND = 'npm run agents:build';
export const CONTENT_STRUCTURE_HEADING = '## Content structure';
export const RESOURCES_HEADING = '## Machine-readable resources';

/**
 * @typedef {import('../data/site-resources.mjs').SiteFacts} SiteFacts
 * @typedef {{ heading: string, lines: string[] }} AgentsBlock
 */

/**
 * @param {string} text
 */
export function lowerFirst(text) {
  return /^[A-Z][a-z'-]*(?=[\s,.:;]|$)/.test(text) ? `${text[0].toLowerCase()}${text.slice(1)}` : text;
}

/**
 * @param {string} summary
 * @param {string | undefined} detail
 */
const withDetail = (summary, detail) => (detail ? `${lowerFirst(summary)} ${detail}` : lowerFirst(summary));

/**
 * @param {string} url
 */
const pagePath = (url) => (url === '/' ? url : url.replace(/\/$/, ''));

/**
 * @typedef {import('../data/site-sections.mjs').SiteRecord} SiteRecord
 * @typedef {import('../data/site-resources.mjs').ResourceRecord} ResourceRecord
 */

/**
 * @param {string} base
 * @param {SiteRecord[]} [records]
 */
export function llmsPageLines(base, records = siteRecords(base)) {
  return records.map(({ name, url, summary }) => `- [${name}](${url}): ${lowerFirst(summary)}`);
}

/**
 * @param {string} base
 * @param {SiteFacts} facts
 * @param {ResourceRecord[]} [resources]
 */
export function llmsResourceLines(base, facts, resources = siteResources(base, facts)) {
  const lines = [];
  for (const record of resources) {
    if (record.path === LLMS_PATH || record.path === null) continue;
    lines.push(`- [${record.name}](${base}${record.path}): ${lowerFirst(record.summary)}`);
    for (const child of record.children ?? []) lines.push(`  - [${child.name}](${base}${child.path}): ${child.summary}`);
  }
  return lines;
}

/**
 * @param {SiteRecord[]} [records]
 */
export function agentsContentStructureLines(records = siteRecords('')) {
  const lines = [];
  for (const { name, url, summary, detail, children } of records) {
    lines.push(`- \`${pagePath(url)}\` — "${name}": ${withDetail(summary, detail)}`);
    for (const child of children ?? []) lines.push(`- \`${child.path}\` — ${child.text}`);
  }
  return lines;
}

/**
 * @param {SiteFacts} facts
 * @param {ResourceRecord[]} [resources]
 */
export function agentsResourceLines(facts, resources = siteResources('', facts)) {
  const lines = [];
  for (const record of resources) {
    if (record.path === AGENTS_PATH) continue;
    const label = record.path === null ? `${record.name}:` : `\`${record.path}\` —`;
    lines.push(`- ${label} ${withDetail(record.summary, record.detail)}`);
    for (const child of record.children ?? []) lines.push(`  - \`${child.path}\` — ${child.summary}`);
  }
  return lines;
}

/**
 * @param {SiteFacts} facts
 * @param {{ records?: SiteRecord[], resources?: ResourceRecord[] }} [registry]
 * @returns {AgentsBlock[]}
 */
export function agentsBlocks(facts, { records = siteRecords(''), resources = siteResources('', facts) } = {}) {
  return [
    { heading: CONTENT_STRUCTURE_HEADING, lines: agentsContentStructureLines(records) },
    { heading: RESOURCES_HEADING, lines: agentsResourceLines(facts, resources) },
  ];
}

/**
 * @param {string} markdown
 * @param {string} heading
 */
function sectionBounds(markdown, heading) {
  const start = markdown.indexOf(`\n${heading}\n`);
  if (start === -1) throw new Error(`${AGENTS_FILE} has no "${heading}" section`);
  const bodyStart = start + heading.length + 2;
  const next = markdown.indexOf('\n## ', bodyStart);
  return { bodyStart, bodyEnd: next === -1 ? markdown.length : next + 1 };
}

/**
 * @param {string[]} lines
 */
const blockBody = (lines) => `\n${lines.join('\n')}\n\n`;

/**
 * @param {string} markdown
 * @param {AgentsBlock[]} blocks
 */
export function writeAgentsBlocks(markdown, blocks) {
  let next = markdown;
  for (const { heading, lines } of blocks) {
    const { bodyStart, bodyEnd } = sectionBounds(next, heading);
    next = `${next.slice(0, bodyStart)}${blockBody(lines)}${next.slice(bodyEnd)}`;
  }
  return next;
}

/**
 * @param {string} line
 */
const lineKey = (line) => line.split(/ — |: /)[0];

/**
 * @param {string} markdown
 * @param {AgentsBlock[]} blocks
 */
export function agentsBlockProblems(markdown, blocks) {
  const problems = [];
  for (const { heading, lines } of blocks) {
    const { bodyStart, bodyEnd } = sectionBounds(markdown, heading);
    const committed = markdown.slice(bodyStart, bodyEnd);
    if (committed === blockBody(lines)) continue;
    const expected = new Set(lines);
    const keys = new Set(lines.map(lineKey));
    const foreign = committed
      .split('\n')
      .filter((line) => line.trim() !== '' && !expected.has(line) && !keys.has(lineKey(line)));
    if (foreign.length > 0) {
      problems.push(
        `${AGENTS_FILE}, "${heading}": the whole section is generated from the registry, and these lines are not: ${foreign.map((line) => JSON.stringify(line)).join(', ')}. A page's text belongs in its record in src/data/site-sections.mjs (summary, detail or children), a resource's in its record in src/data/site-resources.mjs, and other prose in a section of agents.md that is not generated. Then run \`${AGENTS_BUILD_COMMAND}\`.`
      );
    } else {
      problems.push(
        `${AGENTS_FILE}, "${heading}" is stale: it differs from the registry in src/data/site-sections.mjs and src/data/site-resources.mjs. Run \`${AGENTS_BUILD_COMMAND}\`.`
      );
    }
  }
  return problems;
}
