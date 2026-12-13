import { STEWARD_FAST_CHECKS } from '../data/steward-audit-checks.mjs';

export const FIXTURE_ORIGIN = 'https://example.com';

export const AGED_ORIGIN = 'https://aged.example.com';

export const NO_FIXES_ORIGIN = 'https://no-fixes.example.com';

const OUTCOMES = {
  'robots-txt': 'pass',
  'robots-ai-agents': 'fail',
  'content-signals': 'fail',
  sitemap: 'pass',
  'llms-txt': 'fail',
  'llms-txt-links': 'not-applicable',
  'llms-txt-list-items': 'not-applicable',
  'agents-md': 'fail',
  'mcp-discovery': 'pass',
  'a2a-agent-card': 'error',
  'markdown-negotiation-home': 'pass',
  'markdown-negotiation-content': 'error',
  'reading-budget-home': 'not-applicable',
  'reading-budget-content': 'not-applicable',
  'link-headers': 'pass',
};

const OBSERVED = {
  'robots-txt': '200, 3 user-agent group(s), 1 sitemap declaration(s)',
  'robots-ai-agents': 'a blanket "User-agent: * / Disallow: /" blocks every agent, user-triggered ones included',
  'content-signals': 'no Content-Signal directives in robots.txt and no Content-Signal response header',
  sitemap: '200, 42 URL(s), parses as a urlset',
  'llms-txt': '404 — the origin serves no llms.txt',
  'llms-txt-links': 'not run — there is no llms.txt to take links from',
  'llms-txt-list-items': 'not run — there is no llms.txt to read list items from',
  'agents-md': '200, but the response is text/html rather than markdown',
  'mcp-discovery':
    '/.well-known/ai-catalog.json names a server card at https://example.com/mcp/server-card, and it answers with JSON',
  'a2a-agent-card': 'could not fetch: the connection was reset before any response arrived',
  'markdown-negotiation-home': '200 with Content-Type text/markdown and a markdown body',
  'markdown-negotiation-content': 'could not fetch: the connection was reset before any response arrived',
  'reading-budget-home':
    'text: 41% of the first 8,000 characters is content (the main element); markdown: 93% of all 4,210 characters (the whole page, shorter than 8,000) is content',
  'reading-budget-content':
    'text: 68% of the first 8,000 characters is content (the main element); markdown: no markdown twin to measure',
  'link-headers': 'the homepage Link header names an alternate of type text/markdown',
};

const FIXES = {
  'robots-ai-agents':
    'Name the user-triggered agents you want to admit and allow them explicitly, above the blanket ' +
    'rule. A person pointing an assistant at your site is a reader, not a crawler, and the two are ' +
    'different questions.',
  'content-signals':
    'Add Content-Signal directives to robots.txt saying what your content may be used for. Silence ' +
    'is read as consent by some clients and as refusal by others, which is the one answer that ' +
    'helps nobody.',
  'llms-txt':
    'Add an /llms.txt listing your main pages as markdown links. It is the file an assistant reads ' +
    'first when it wants to know what a site is for.',
  'agents-md':
    'Serve /agents.md as text/markdown. A brief that comes back as a rendered page is a brief an ' +
    'agent has to strip tags out of before it can read a word of it.',
};

const EVIDENCE = {
  'robots-ai-agents': [
    {
      url: 'https://example.com/robots.txt',
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      excerpt: 'User-agent: * Disallow: / Sitemap: https://example.com/sitemap.xml',
    },
  ],
  'content-signals': [
    { url: 'https://example.com/robots.txt', note: 'no Content-Signal directive on any group' },
  ],
  'llms-txt': [
    { url: 'https://example.com/llms.txt', status: 404, headers: { 'content-type': 'text/html' } },
  ],
  'agents-md': [
    {
      url: 'https://example.com/agents.md',
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        link: '<https://example.com/agents.md>;rel="alternate";type="text/markdown";title="agents-brief-machine-readable-alternate"',
      },
      excerpt: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Agents</title>',
      note: 'redirected via https://example.com/agents',
    },
  ],
};

/**
 * @param {{ now?: Date, minutesAgo?: number, origin?: string }} options
 */
export function fixtureAudit({
  now = new Date(),
  origin = FIXTURE_ORIGIN,
  minutesAgo = origin === AGED_ORIGIN ? 60 : 3,
} = {}) {
  const finished = new Date(now.getTime() - minutesAgo * 60_000);
  const started = new Date(finished.getTime() - 2400);

  const checks = STEWARD_FAST_CHECKS.map((check) => {
    const outcome = OUTCOMES[check.id] ?? 'error';
    const status = origin === NO_FIXES_ORIGIN && outcome === 'fail' ? 'pass' : outcome;
    return {
      id: check.id,
      title: check.title,
      category: check.category,
      severity: check.severity,
      status,
      observed: OBSERVED[check.id] ?? 'no observation recorded',
      ...(status === 'fail' && FIXES[check.id] ? { fix: FIXES[check.id] } : {}),
      evidence: EVIDENCE[check.id] ?? [],
    };
  });

  return {
    schemaVersion: 2,
    tool: { name: 'steward-audit', version: '0.2.0', path: 'function' },
    target: { input: origin, origin },
    startedAt: started.toISOString(),
    finishedAt: finished.toISOString(),
    durationMs: finished.getTime() - started.getTime(),
    requests: 15,
    categories: [],
    checks,
    notes: [
      'Run with --fast: the rendered-experience checks (Lighthouse, axe) were skipped, so that ' +
        'category is empty rather than clean.',
    ],
  };
}

/**
 * @param {{ env: Record<string, string | undefined>, now: Date, origin: string }} options
 */
export function reportFixture({ env, now, origin }) {
  if (env.AUDIT_REPORT_FIXTURE !== '1' || env.VERCEL) return null;
  return fixtureAudit({ now, origin });
}
