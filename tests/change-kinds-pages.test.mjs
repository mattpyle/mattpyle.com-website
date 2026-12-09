import assert from 'node:assert/strict';
import test from 'node:test';
import { builtPages, canon, read } from './helpers/built-pages.mjs';
import { sitePages, siteSections } from '../src/data/site-sections.mjs';

/**
 * @type {Record<string, string>}
 */
const EXEMPT = {
  '/404': 'the error page, not a destination',
  '/design-system': 'unlisted design-system workbench, kept out of navigation and indexes until promoted',
};

/** @param {string} source */
export function llmsPages(source) {
  const start = source.indexOf("lines.push('## Pages');");
  const end = source.indexOf("lines.push('## ", start + 1);
  assert.ok(start !== -1 && end !== -1, 'src/pages/llms.txt.ts has a "## Pages" section');
  const fixLogPath = /path:\s*'([^']+)'/.exec(read('src/lib/fix-log-name.ts'))?.[1];
  assert.ok(fixLogPath, 'src/lib/fix-log-name.ts names the fix log path');
  const section = source.slice(start, end).replaceAll('${FIX_LOG.path}', fixLogPath);
  return new Set([...section.matchAll(/\]\(\$\{base\}(\/[^)\s]*)\)/g)].map((match) => canon(match[1])));
}

/** @param {string} markdown */
export function agentsPages(markdown) {
  const start = markdown.indexOf('## Content structure');
  const end = markdown.indexOf('\n## ', start + 1);
  assert.ok(start !== -1 && end !== -1, 'public/agents.md has a "## Content structure" section');
  return new Set(
    [...markdown.slice(start, end).matchAll(/^- `(\/[^`<]*)`/gm)].map((match) => canon(match[1]))
  );
}

/**
 * @param {{built: Set<string>, registry: Set<string>, llms: Set<string>, agents: Set<string>, exempt?: Record<string, string>}} input
 */
export function surfaceProblems({ built, registry, llms, agents, exempt = EXEMPT }) {
  const problems = [];
  for (const page of [...built].sort()) {
    if (page in exempt) continue;
    if (!registry.has(page)) problems.push(`${page} is built but missing from the section registry (src/data/site-sections.mjs)`);
  }
  for (const page of [...registry].sort()) {
    if (!llms.has(page)) problems.push(`${page} is in the section registry but missing from llms.txt (src/pages/llms.txt.ts)`);
    if (!agents.has(page)) problems.push(`${page} is in the section registry but missing from agents.md (public/agents.md, Content structure)`);
  }
  return problems;
}

const registry = new Set([...siteSections('').map((s) => s.url), ...sitePages('').map((s) => s.url)].map(canon));

test('every built page is on the registry, llms.txt and agents.md', () => {
  const problems = surfaceProblems({
    built: builtPages(),
    registry,
    llms: llmsPages(read('src/pages/llms.txt.ts')),
    agents: agentsPages(read('public/agents.md')),
  });
  assert.deepEqual(problems, [], `\n${problems.join('\n')}`);
});

test('every exemption has a reason and names a page that is built', () => {
  const built = builtPages();
  for (const [page, reason] of Object.entries(EXEMPT)) {
    assert.ok(reason.trim().length > 0, `${page} is exempt with no reason`);
    assert.ok(built.has(page), `${page} is exempt but is not a built page; remove the exemption`);
  }
});

test('the check names the page and the surface when one is missing', () => {
  const base = { built: new Set(['/', '/new']), registry: new Set(['/', '/new']), llms: new Set(['/', '/new']), agents: new Set(['/', '/new']) };
  assert.deepEqual(surfaceProblems(base), []);
  assert.match(surfaceProblems({ ...base, registry: new Set(['/']) }).join('\n'), /\/new is built but missing from the section registry/);
  assert.match(surfaceProblems({ ...base, llms: new Set(['/']) }).join('\n'), /\/new .* missing from llms\.txt/);
  assert.match(surfaceProblems({ ...base, agents: new Set(['/']) }).join('\n'), /\/new .* missing from agents\.md/);
  assert.deepEqual(surfaceProblems({ ...base, registry: new Set(['/']), exempt: { '/new': 'test' } }), []);
});
