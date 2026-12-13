import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { realSitePath } from '../helpers/real-site.js';
import { runFastAudit } from '../../src/lib/agent-audit/checks.js';
import {
  DECISION_CLASSES,
  HEADER_EXCERPT_MAX,
  type AuditResult,
  type CheckResult,
} from '../../src/lib/agent-audit/result.js';

type Break =
  | 'no-robots'
  | 'robots-html'
  | 'robots-malformed'
  | 'robots-blocks-claude-user'
  | 'robots-blocks-auditor'
  | 'no-content-signal'
  | 'content-signal-header-only'
  | 'content-signal-both'
  | 'sitemap-undeclared'
  | 'no-sitemap'
  | 'no-llms'
  | 'llms-html'
  | 'llms-unparseable'
  | 'llms-prose-bullet'
  | 'llms-links-inside-prose'
  | 'llms-many-links'
  | 'llms-dead-link'
  | 'huge-link-header'
  | 'agent-card-legacy-url'
  | 'agent-card-no-endpoint'
  | 'many-declared-sitemaps'
  | 'no-agents-md'
  | 'agents-md-html'
  | 'no-vary'
  | 'negotiation-ignored'
  | 'markdown-is-another-page'
  | 'no-link-header'
  | 'no-well-known'
  | 'mcp-old-path-only'
  | 'mcp-old-path-html'
  | 'mcp-catalog-without-server'
  | 'mcp-catalog-down'
  | 'mcp-card-inline'
  | 'mcp-card-missing'
  | 'mcp-card-not-json'
  | 'mcp-card-down'
  | 'mcp-card-unnamed'
  | 'mcp-card-bad-url';

const POST_PATH = '/writing/hello/';
const POST_TITLE = 'Hello World, a post';
const HOME_TITLE = 'Example, an entirely fictional test site';
const HEAVY_PATH = '/heavy/';
const HEAVY_TITLE = 'A page behind sixty links';

interface Mock {
  origin: string;
  requests: string[];
  close: () => Promise<void>;
}

interface SiteOptions {
  offsiteLinkOrigin?: string;
  offsiteCardOrigin?: string;
}

const CATALOG_PATH = '/.well-known/ai-catalog.json';
const CARD_PATH = '/mcp/server-card';
const RETIRED_MCP_PATH = '/.well-known/mcp-server';
const CARD_TYPE = 'application/mcp-server-card+json';
const CARD = { name: 'com.example/mcp', remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }] };

function catalogFor(broken: Break | undefined, cardOrigin: string): object {
  const agent = { identifier: 'urn:air:example.com:agent:a', type: 'application/a2a-agent-card+json' };
  if (broken === 'mcp-catalog-without-server') return { specVersion: '0.9', entries: [agent] };
  const server = { identifier: 'urn:air:example.com:mcp:a', type: CARD_TYPE };
  const where =
    broken === 'mcp-card-inline'
      ? { data: CARD }
      : broken === 'mcp-card-unnamed'
        ? {}
        : broken === 'mcp-card-bad-url'
          ? { url: 'http://[' }
          : { url: `${cardOrigin}${CARD_PATH}` };
  return { specVersion: '0.9', entries: [agent, { ...server, ...where }] };
}

async function mockSite(broken?: Break, opts: SiteOptions = {}): Promise<Mock> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = (req.url ?? '/').split('?')[0];
    requests.push(url);
    const accept = String(req.headers.accept ?? '');
    const wantsMarkdown = /text\/markdown/.test(accept);

    const send = (status: number, type: string, body: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': type, ...headers });
      res.end(body);
    };
    const htmlCatchAll = () => send(200, 'text/html', `<!doctype html><title>Not found</title>`);

    if (url === '/robots.txt') {
      if (broken === 'no-robots') return send(404, 'text/plain', 'nope');
      if (broken === 'robots-html') return htmlCatchAll();
      const lines = ['User-agent: *', 'Disallow: /admin/'];
      if (broken === 'robots-malformed') lines.push('Disallow /oops');
      if (broken === 'robots-blocks-claude-user') lines.push('', 'User-agent: Claude-User', 'Disallow: /');
      if (broken === 'robots-blocks-auditor') lines.push('', 'User-agent: steward-audit', 'Disallow: /');
      if (broken === 'many-declared-sitemaps') {
        for (let i = 1; i <= 5; i++) lines.push('', `Sitemap: ${origin}/extra-sitemap-${i}.xml`);
      } else if (broken !== 'sitemap-undeclared' && broken !== 'no-sitemap') {
        lines.push('', `Sitemap: ${origin}/sitemap-index.xml`);
      }
      if (broken !== 'no-content-signal' && broken !== 'content-signal-header-only') {
        lines.push('Content-Signal: search=yes, ai-train=no');
      }
      return send(200, 'text/plain', `${lines.join('\n')}\n`);
    }

    if (url === '/sitemap-index.xml') {
      if (broken === 'no-sitemap') return send(404, 'text/plain', 'nope');
      return send(
        200,
        'application/xml',
        `<?xml version="1.0"?><sitemapindex><sitemap><loc>${origin}/sitemap-pages.xml</loc></sitemap></sitemapindex>`,
      );
    }
    if (url === '/sitemap-pages.xml') {
      return send(
        200,
        'application/xml',
        `<?xml version="1.0"?><urlset><url><loc>${origin}/</loc></url><url><loc>${origin}${POST_PATH}</loc></url></urlset>`,
      );
    }
    if (url === '/sitemap.xml' || /^\/extra-sitemap-\d\.xml$/.test(url)) {
      return send(404, 'text/plain', 'nope');
    }

    if (url === '/llms.txt') {
      if (broken === 'no-llms') return send(404, 'text/plain', 'nope');
      if (broken === 'llms-html') return htmlCatchAll();
      if (broken === 'llms-unparseable') {
        return send(200, 'text/plain', 'just some prose, no headings and no links\n');
      }
      if (opts.offsiteLinkOrigin) {
        return send(
          200,
          'text/plain',
          `# Example

> A fictional test site.

## Elsewhere

- [Off-site](${opts.offsiteLinkOrigin}/page): on another host
`,
        );
      }
      const target = broken === 'llms-dead-link' ? '/writing/deleted/' : POST_PATH;
      let extra = '';
      if (broken === 'llms-prose-bullet') extra = '- **A thing with no URL**: prose only\n';
      if (broken === 'llms-links-inside-prose') {
        extra =
          `- Read the [changelog](${origin}${POST_PATH}) or the [archive](${origin}/) for more.\n`;
      }
      if (broken === 'llms-many-links') {
        for (let i = 1; i <= 7; i++) extra += `- [Extra ${i}](${origin}${POST_PATH}): a post\n`;
      }
      return send(
        200,
        'text/plain',
        `# Example\n\n> A fictional test site.\n\n## Writing\n\n- [${POST_TITLE}](${origin}${target}): a post\n${extra}`,
      );
    }

    if (url === '/agents.md') {
      if (broken === 'no-agents-md') return send(404, 'text/plain', 'nope');
      if (broken === 'agents-md-html') return htmlCatchAll();
      return send(
        200,
        'text/markdown',
        '# For agents\n\nThis site publishes markdown variants of every page. Fetch them with Accept: text/markdown.\n',
      );
    }

    if (url === CATALOG_PATH) {
      if (broken === 'no-well-known' || broken === 'mcp-old-path-only') return send(404, 'text/plain', 'nope');
      if (broken === 'mcp-old-path-html') return htmlCatchAll();
      if (broken === 'mcp-catalog-down') return void req.socket.destroy();
      return send(
        200,
        'application/ai-catalog+json',
        JSON.stringify(catalogFor(broken, opts.offsiteCardOrigin ?? origin)),
      );
    }
    if (url === CARD_PATH) {
      if (broken === 'mcp-card-missing') return send(404, 'text/plain', 'nope');
      if (broken === 'mcp-card-not-json') return htmlCatchAll();
      if (broken === 'mcp-card-down') return void req.socket.destroy();
      if (!accept.includes(CARD_TYPE)) return send(406, 'text/plain', 'ask for the card type');
      return send(200, CARD_TYPE, JSON.stringify(CARD));
    }
    if (url === RETIRED_MCP_PATH) {
      if (broken === 'no-well-known') return send(404, 'text/plain', 'nope');
      if (broken === 'mcp-old-path-html') return htmlCatchAll();
      return send(200, 'application/json', JSON.stringify({ endpoint: `${origin}/mcp` }));
    }
    if (url === '/.well-known/agent-card.json') {
      if (broken === 'no-well-known') return send(404, 'text/plain', 'nope');
      if (broken === 'agent-card-legacy-url') {
        return send(200, 'application/json', JSON.stringify({ name: 'Example agent', url: `${origin}/a2a` }));
      }
      if (broken === 'agent-card-no-endpoint') {
        return send(200, 'application/json', JSON.stringify({ name: 'Example agent' }));
      }
      return send(
        200,
        'application/json',
        JSON.stringify({
          name: 'Example agent',
          supportedInterfaces: [{ transport: 'JSONRPC', url: `${origin}/a2a` }],
        }),
      );
    }
    if (url === '/.well-known/agent.json') return send(404, 'text/plain', 'nope');

    if (url === '/' || url === POST_PATH) {
      const title = url === '/' ? HOME_TITLE : POST_TITLE;
      const vary: Record<string, string> = broken === 'no-vary' ? {} : { vary: 'Accept' };
      const caching = { 'cache-control': 'public, max-age=0, must-revalidate', age: '7', 'x-cache': 'HIT' };
      const signal: Record<string, string> =
        broken === 'content-signal-header-only' || broken === 'content-signal-both'
          ? { 'content-signal': 'ai-train=yes, search=yes, ai-input=yes' }
          : {};
      if (wantsMarkdown && broken !== 'negotiation-ignored') {
        const body =
          broken === 'markdown-is-another-page'
            ? '---\ntitle: "Some other page entirely"\n---\n\nWrong content.\n'
            : `---\ntitle: "${title}"\n---\n\nBody of ${title}.\n`;
        return send(200, 'text/markdown', body, { ...vary, ...caching, ...signal });
      }
      const alternate = `<${origin}${url === '/' ? '/index.md' : `${url.replace(/\/$/, '')}.md`}>; rel="alternate"; type="text/markdown"`;
      const link: Record<string, string> =
        broken === 'no-link-header'
          ? {}
          : {
              link:
                broken === 'huge-link-header'
                  ?
                    `${Array.from({ length: 120 }, (_, i) => `<${origin}/_astro/chunk-${i}.js>; rel=preload; as=script`).join(', ')}, ${alternate}`
                  : alternate,
            };
      return send(
        200,
        'text/html',
        `<!doctype html><title>${title}</title><nav><a href="/">Home</a> <a href="${POST_PATH}">Writing</a></nav><main><h1>${title}</h1><p>Body of ${title}.</p></main>`,
        {
          ...vary,
          ...caching,
          ...signal,
          ...link,
        },
      );
    }

    if (url === HEAVY_PATH) {
      if (wantsMarkdown) {
        return send(
          200,
          'text/markdown',
          `---\ntitle: "${HEAVY_TITLE}"\n---\n\n${Array.from({ length: 60 }, (_, i) => `- [Section ${i}](/s/${i}/)`).join('\n')}\n\n# ${HEAVY_TITLE}\n\nBody of the heavy page.\n`,
          { vary: 'Accept' },
        );
      }
      const links = Array.from({ length: 60 }, (_, i) => `<a href="/section-${i}/page/">Section ${i}</a>`).join(' ');
      return send(
        200,
        'text/html',
        `<!doctype html><title>${HEAVY_TITLE}</title><nav>${links}</nav><main><h1>${HEAVY_TITLE}</h1><p>Body of the heavy page.</p></main>`,
        { vary: 'Accept' },
      );
    }

    return send(404, 'text/html', '<!doctype html><title>Not found</title>');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function mockThirdParty(): Promise<Mock> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    requests.push(url);
    if (url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(['User-agent: *', 'Disallow: /', ''].join('\n'));
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Off-site page</title>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function mockRedirector(target: string): Promise<Mock> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push((req.url ?? '/').split('?')[0]);
    res.writeHead(308, { location: `${target}${req.url ?? '/'}` });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function audit(t: { after: (fn: () => unknown) => void }, broken?: Break): Promise<AuditResult> {
  const mock = await mockSite(broken);
  t.after(() => mock.close());
  return runFastAudit(mock.origin, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });
}

function check(result: AuditResult, id: string): CheckResult {
  const found = result.checks.find((c) => c.id === id);
  assert.ok(found, `no check with id "${id}"`);
  return found;
}

test('a fully agent-ready site passes every check', async (t) => {
  const result = await audit(t);
  const failed = result.checks.filter(
    (c) => c.status !== 'pass' && !c.id.startsWith('reading-budget-'),
  );
  assert.deepEqual(
    failed.map((c) => `${c.id}: ${c.observed}`),
    [],
  );
  assert.equal(result.schemaVersion, 2);
  assert.ok(result.requests > 0);
  assert.equal(result.categories.length, 4);
  assert.ok(!('score' in result));
});

test('the /steward page lists exactly the checks this tier runs, in order', async (t) => {
  const specifier = pathToFileURL(realSitePath('src/data/steward-audit-checks.mjs')).href;
  const { STEWARD_FAST_CHECKS } = (await import(specifier)) as {
    STEWARD_FAST_CHECKS: { id: string; title: string; category: string; severity: string }[];
  };

  const result = await audit(t);
  assert.deepEqual(
    STEWARD_FAST_CHECKS.map(({ id, title, category, severity }) => ({ id, title, category, severity })),
    result.checks.map(({ id, title, category, severity }) => ({ id, title, category, severity })),
  );
});

test('every check carries evidence and every failure carries a fix', async (t) => {
  const result = await audit(t, 'no-llms');
  for (const c of result.checks) {
    assert.ok(c.observed.length > 0, `${c.id} has no observed line`);
    if (c.status === 'fail') {
      assert.ok(c.fix && c.fix.length > 30, `${c.id} failed without a usable fix statement`);
    }
  }
  const llms = check(result, 'llms-txt');
  assert.equal(llms.status, 'fail');
  assert.equal(llms.evidence[0].status, 404);
});

test('a missing surface is a finding, not a crash', async (t) => {
  const result = await audit(t, 'no-agents-md');
  assert.equal(check(result, 'agents-md').status, 'fail');
  assert.equal(check(result, 'llms-txt').status, 'pass');
});

test('an HTML catch-all answering 200 for llms.txt is a fail, not a pass', async (t) => {
  const result = await audit(t, 'llms-html');
  const llms = check(result, 'llms-txt');
  assert.equal(llms.status, 'fail');
  assert.match(llms.observed, /HTML page/);
});

test('the same trap is caught on agents.md', async (t) => {
  const result = await audit(t, 'agents-md-html');
  assert.equal(check(result, 'agents-md').status, 'fail');
  assert.match(check(result, 'agents-md').observed, /HTML page/);
});

test('an llms.txt that does not follow the format fails with the reason', async (t) => {
  const result = await audit(t, 'llms-unparseable');
  const llms = check(result, 'llms-txt');
  assert.equal(llms.status, 'fail');
  assert.match(llms.observed, /no links in any section/);
  assert.equal(check(result, 'llms-txt-links').status, 'not-applicable');
});

test('a dead link in llms.txt is caught by following it', async (t) => {
  const result = await audit(t, 'llms-dead-link');
  assert.equal(check(result, 'llms-txt').status, 'pass', 'the file itself is well-formed');
  const links = check(result, 'llms-txt-links');
  assert.equal(links.status, 'fail');
  assert.match(links.observed, /\(404\)/);
});

test('markdown negotiation: ignoring Accept is a fail on both pages', async (t) => {
  const result = await audit(t, 'negotiation-ignored');
  for (const id of ['markdown-negotiation-home', 'markdown-negotiation-content']) {
    assert.equal(check(result, id).status, 'fail', id);
    assert.match(check(result, id).observed, /ignored/);
  }
});

test('markdown negotiation: markdown without Vary: Accept is a fail', async (t) => {
  const result = await audit(t, 'no-vary');
  const home = check(result, 'markdown-negotiation-home');
  assert.equal(home.status, 'fail');
  assert.match(home.observed, /Vary header/);
});

test('markdown negotiation: serving the wrong page as markdown is caught', async (t) => {
  const result = await audit(t, 'markdown-is-another-page');
  const post = check(result, 'markdown-negotiation-content');
  assert.equal(post.status, 'fail');
  assert.match(post.observed, /different page/);
});

test('the content page is taken from the sitemap, not guessed', async (t) => {
  const result = await audit(t, 'no-sitemap');
  assert.equal(check(result, 'sitemap').status, 'fail');
  const post = check(result, 'markdown-negotiation-content');
  assert.equal(post.status, 'not-applicable');
  assert.match(post.observed, /does not guess/);
});

test('an apex that redirects to www still gets its content page from the www sitemap', async (t) => {
  const site = await mockSite();
  t.after(() => site.close());
  const apex = await mockRedirector(site.origin);
  t.after(() => apex.close());

  const result = await runFastAudit(apex.origin, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });

  const post = check(result, 'markdown-negotiation-content');
  assert.equal(post.status, 'pass', post.observed);
  assert.ok(site.requests.includes(POST_PATH), 'the content page was never fetched');
  assert.equal(result.target.origin, apex.origin, 'the report no longer names the address typed');
});

test('a sitemap that exists but is undeclared is a finding, and is still used', async (t) => {
  const result = await audit(t, 'sitemap-undeclared');
  const sitemap = check(result, 'sitemap');
  assert.equal(sitemap.status, 'fail');
  assert.match(sitemap.observed, /robots\.txt does not declare it/);
  assert.equal(check(result, 'markdown-negotiation-content').status, 'pass');
});

test('no robots.txt fails robots and stands down the checks that read it', async (t) => {
  const result = await audit(t, 'no-robots');
  assert.equal(check(result, 'robots-txt').status, 'fail');
  assert.equal(check(result, 'robots-ai-agents').status, 'not-applicable');
  assert.equal(check(result, 'content-signals').status, 'not-applicable');
  assert.equal(check(result, 'sitemap').status, 'fail');
});

test('robots.txt that returns HTML is a fail', async (t) => {
  const result = await audit(t, 'robots-html');
  assert.match(check(result, 'robots-txt').observed, /HTML page/);
});

test('a malformed robots.txt line is reported with its line number', async (t) => {
  const result = await audit(t, 'robots-malformed');
  const robots = check(result, 'robots-txt');
  assert.equal(robots.status, 'fail');
  assert.ok(robots.evidence.some((e) => /line 3/.test(e.note ?? '')), 'the line number is not in the evidence');
});

test('blocking a user-triggered AI agent is a high-severity failure', async (t) => {
  const result = await audit(t, 'robots-blocks-claude-user');
  const ai = check(result, 'robots-ai-agents');
  assert.equal(ai.status, 'fail');
  assert.equal(ai.severity, 'high');
  assert.match(ai.observed, /Claude-User/);
});

test('the auditor obeys a robots.txt that disallows it', async (t) => {
  const result = await audit(t, 'robots-blocks-auditor');
  for (const id of ['llms-txt', 'agents-md', 'markdown-negotiation-home', 'sitemap', 'a2a-agent-card']) {
    assert.equal(check(result, id).status, 'not-applicable', id);
  }
  assert.ok(
    result.notes.some((n) => /disallows this auditor/.test(n)),
    'the run notes do not say why everything stood down',
  );
  assert.equal(result.requests, 1);
});

test('a prose-only bullet in llms.txt is its own low-severity finding', async (t) => {
  const result = await audit(t, 'llms-prose-bullet');
  assert.equal(check(result, 'llms-txt').status, 'pass');
  const items = check(result, 'llms-txt-list-items');
  assert.equal(items.status, 'fail');
  assert.equal(items.severity, 'low');
  assert.match(items.evidence[0].note ?? '', /A thing with no URL/);
});

test('an A2A card is accepted in both the 1.0 and the pre-1.0 shape', async (t) => {
  const modern = await audit(t);
  assert.equal(check(modern, 'a2a-agent-card').status, 'pass');
  const legacy = await audit(t, 'agent-card-legacy-url');
  assert.equal(check(legacy, 'a2a-agent-card').status, 'pass');
});

test('an A2A card with no endpoint at all is a fail', async (t) => {
  const result = await audit(t, 'agent-card-no-endpoint');
  const card = check(result, 'a2a-agent-card');
  assert.equal(card.status, 'fail');
  assert.match(card.observed, /does not name the agent and an endpoint/);
});

test('only the first few declared sitemaps are fetched, and the summary says so', async (t) => {
  const mock = await mockSite('many-declared-sitemaps');
  t.after(() => mock.close());
  const result = await runFastAudit(mock.origin, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });

  const fetchedSitemaps = mock.requests.filter((u) => /^\/extra-sitemap-\d\.xml$/.test(u));
  assert.equal(fetchedSitemaps.length, 3, 'more than the cap were fetched');
  const sitemap = check(result, 'sitemap');
  assert.equal(sitemap.status, 'fail');
  assert.ok(
    sitemap.evidence.some((e) => /declares 5 sitemaps; only the first 3 were fetched/.test(e.note ?? '')),
    'the cap was applied silently',
  );
});

test('an off-origin llms.txt link is judged by that host\'s robots.txt, not this one\'s', async (t) => {
  const third = await mockThirdParty();
  t.after(() => third.close());
  const mock = await mockSite(undefined, { offsiteLinkOrigin: third.origin });
  t.after(() => mock.close());

  const result = await runFastAudit(mock.origin, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });

  const links = check(result, 'llms-txt-links');
  assert.equal(links.status, 'not-applicable', 'a link that was never fetched was reported as resolving');
  assert.ok(
    links.evidence.some((e) => (e.note ?? '').includes(`${third.origin}/robots.txt`)),
    'the evidence does not name whose robots.txt refused the link',
  );
  assert.deepEqual(third.requests, ['/robots.txt']);
});

test('the optional surfaces are reported at low severity', async (t) => {
  const result = await audit(t, 'no-well-known');
  for (const id of ['mcp-discovery', 'a2a-agent-card']) {
    assert.equal(check(result, id).status, 'fail', id);
    assert.equal(check(result, id).severity, 'low', id);
  }
});

function mcpRequests(mock: Mock): string[] {
  return mock.requests.filter((u) => [CATALOG_PATH, CARD_PATH, RETIRED_MCP_PATH].includes(u));
}

async function mcpAudit(
  t: { after: (fn: () => unknown) => void },
  broken?: Break,
  opts: SiteOptions = {},
): Promise<{ mcp: CheckResult; mock: Mock }> {
  const mock = await mockSite(broken, opts);
  t.after(() => mock.close());
  const result = await runFastAudit(mock.origin, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });
  return { mcp: check(result, 'mcp-discovery'), mock };
}

async function mockCardHost(robotsTxt: string): Promise<Mock> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    requests.push(url);
    const type = url === '/robots.txt' ? 'text/plain' : CARD_TYPE;
    res.writeHead(200, { 'content-type': type });
    res.end(url === '/robots.txt' ? robotsTxt : JSON.stringify(CARD));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('the retired check id is not in the engine', async (t) => {
  const result = await audit(t);
  assert.ok(!result.checks.some((c) => c.id === 'well-known-mcp-server'));
});

test('a catalogue naming a card that answers passes, in two requests', async (t) => {
  const { mcp, mock } = await mcpAudit(t);
  assert.equal(mcp.status, 'pass');
  assert.equal(mcp.observed, `${CATALOG_PATH} names a server card at ${mock.origin}${CARD_PATH}, and it answers with JSON`);
  assert.deepEqual(mcpRequests(mock), [CATALOG_PATH, CARD_PATH]);
});

test('an inline server card passes without a second request', async (t) => {
  const { mcp, mock } = await mcpAudit(t, 'mcp-card-inline');
  assert.equal(mcp.status, 'pass');
  assert.match(mcp.observed, /carries a server card inline/);
  assert.deepEqual(mcpRequests(mock), [CATALOG_PATH]);
});

test('a card on another origin costs that origin one robots.txt and the card', async (t) => {
  const host = await mockCardHost('User-agent: *\nAllow: /\n');
  t.after(() => host.close());
  const { mcp, mock } = await mcpAudit(t, undefined, { offsiteCardOrigin: host.origin });
  assert.equal(mcp.status, 'pass');
  assert.deepEqual(mcpRequests(mock), [CATALOG_PATH]);
  assert.deepEqual(host.requests, ['/robots.txt', CARD_PATH]);
});

test('a card its own host refuses to this auditor is not judged', async (t) => {
  const host = await mockCardHost('User-agent: *\nDisallow: /\n');
  t.after(() => host.close());
  const { mcp } = await mcpAudit(t, undefined, { offsiteCardOrigin: host.origin });
  assert.equal(mcp.status, 'not-applicable');
  assert.deepEqual(host.requests, ['/robots.txt']);
});

test('a catalogue entry that leads to no card fails and says how', async (t) => {
  const cases: Array<[Break, RegExp]> = [
    ['mcp-card-missing', /returned 404$/],
    ['mcp-card-not-json', /is not valid JSON$/],
    ['mcp-card-down', /could not be fetched: /],
    ['mcp-card-unnamed', /has neither url nor data$/],
    ['mcp-card-bad-url', /url is not a URL: http:\/\/\[$/],
  ];
  for (const [broken, how] of cases) {
    const { mcp, mock } = await mcpAudit(t, broken);
    assert.equal(mcp.status, 'fail', broken);
    assert.match(mcp.observed, /^the catalogue's MCP server entry does not lead to a card: /, broken);
    assert.match(mcp.observed, how, broken);
    assert.match(mcp.fix ?? '', /application\/mcp-server-card\+json/, broken);
    assert.ok(!mock.requests.includes(RETIRED_MCP_PATH), broken);
  }
});

test('a site found only at the retired path fails and is told both current routes', async (t) => {
  for (const broken of ['mcp-old-path-only', 'mcp-catalog-without-server'] as const) {
    const { mcp, mock } = await mcpAudit(t, broken);
    assert.equal(mcp.status, 'fail', broken);
    assert.match(mcp.observed, /^\/\.well-known\/mcp-server answers, but /, broken);
    assert.match(mcp.fix ?? '', /<your MCP URL>\/server-card/, broken);
    assert.match(mcp.fix ?? '', /\/\.well-known\/ai-catalog\.json/, broken);
    assert.deepEqual(mcpRequests(mock), [CATALOG_PATH, RETIRED_MCP_PATH], broken);
  }
});

test('a site with neither route has nothing to fix unless it runs a server', async (t) => {
  for (const broken of ['no-well-known', 'mcp-old-path-html'] as const) {
    const { mcp } = await mcpAudit(t, broken);
    assert.equal(mcp.status, 'fail', broken);
    assert.equal(
      mcp.observed,
      `no MCP server card in ${CATALOG_PATH}, and no ${RETIRED_MCP_PATH}`,
      broken,
    );
    assert.match(mcp.fix ?? '', /this is nothing to fix\.$/, broken);
  }
});

test('an unreachable catalogue is an error, not a verdict', async (t) => {
  const { mcp, mock } = await mcpAudit(t, 'mcp-catalog-down');
  assert.equal(mcp.status, 'error');
  assert.deepEqual(mcpRequests(mock), [CATALOG_PATH]);
});

test('a missing Link header is a low-severity finding', async (t) => {
  const result = await audit(t, 'no-link-header');
  const link = check(result, 'link-headers');
  assert.equal(link.status, 'fail');
  assert.equal(link.severity, 'low');
});

test('a kilobyte-long header value is bounded in the evidence', async (t) => {
  const result = await audit(t, 'huge-link-header');
  const link = check(result, 'link-headers');
  const value = link.evidence[0].headers?.link ?? '';
  assert.ok(value.length > 0, 'the Link header is not in the evidence at all');
  assert.ok(value.length <= HEADER_EXCERPT_MAX + 1, `the header value was quoted at ${value.length} characters`);
  assert.ok(value.endsWith('…'), 'the truncation is silent');
});

test('the two negotiation evidence lines say which request each came from', async (t) => {
  const result = await audit(t, 'negotiation-ignored');
  const home = check(result, 'markdown-negotiation-home');
  const notes = home.evidence.map((e) => e.note ?? '');
  assert.ok(notes.some((n) => /plain request, Accept: text\/html/.test(n)), notes.join(' | '));
  assert.ok(notes.some((n) => /markdown request, Accept: text\/markdown/.test(n)), notes.join(' | '));
});

test('the negotiation evidence records the cache headers the Vary finding depends on', async (t) => {
  const result = await audit(t, 'no-vary');
  const home = check(result, 'markdown-negotiation-home');
  assert.equal(home.status, 'fail');
  const headers = home.evidence[0].headers ?? {};
  for (const name of ['cache-control', 'age', 'x-cache']) {
    assert.ok(name in headers, `the evidence does not record ${name}`);
  }
  assert.match(home.observed, /shared cache that stores this response/);
  assert.match(home.fix ?? '', /depends on whether/);
});

test('the llms.txt link check says how many links it sampled', async (t) => {
  const result = await audit(t, 'llms-many-links');
  const links = check(result, 'llms-txt-links');
  assert.equal(links.status, 'pass');
  assert.match(links.observed, /all 3 sampled link\(s\) return 200/);
  assert.match(links.observed, /8 link\(s\) in the file/);
});

test('a bullet with links inside prose is reported differently from one with none', async (t) => {
  const prose = await audit(t, 'llms-prose-bullet');
  const proseItems = check(prose, 'llms-txt-list-items');
  assert.equal(proseItems.status, 'fail');
  assert.match(proseItems.observed, /contain no link at all/);
  assert.match(proseItems.evidence[0].note ?? '', /^no link: /);
  assert.match(proseItems.fix ?? '', /nothing for a client to collect/);

  const inside = await audit(t, 'llms-links-inside-prose');
  const insideItems = check(inside, 'llms-txt-list-items');
  assert.equal(insideItems.status, 'fail');
  assert.match(insideItems.observed, /carry 2 link\(s\) but do not lead with one/);
  assert.match(insideItems.evidence[0].note ?? '', /^2 link\(s\), none leading: /);
  assert.doesNotMatch(insideItems.fix ?? '', /nothing for a client to collect/);
  assert.match(insideItems.fix ?? '', /not invisible/);
});

test('a missing Content-Signal line is a low-severity finding', async (t) => {
  const result = await audit(t, 'no-content-signal');
  const signals = check(result, 'content-signals');
  assert.equal(signals.status, 'fail');
  assert.equal(signals.severity, 'low');
  assert.match(signals.observed, /no Content-Signal directive in robots\.txt, and no Content-Signal response header/);
});

test('a Content-Signal response header is an expressed signal, not an absent one', async (t) => {
  const result = await audit(t, 'content-signal-header-only');
  const signals = check(result, 'content-signals');
  assert.equal(signals.status, 'pass');
  assert.match(signals.observed, /expressed as a Content-Signal response header, but not in robots\.txt/);
  assert.equal(signals.evidence[0].headers?.['content-signal'], 'ai-train=yes, search=yes, ai-input=yes');
});

test('both places carrying the signal is reported as both', async (t) => {
  const result = await audit(t, 'content-signal-both');
  const signals = check(result, 'content-signals');
  assert.equal(signals.status, 'pass');
  assert.match(signals.observed, /in robots\.txt, and repeats the signal as a response header/);
  assert.equal(signals.evidence.length, 2);
});

test('the check keeps its place in the report even though it is decided last', async (t) => {
  const result = await audit(t);
  assert.deepEqual(
    result.checks.slice(0, 3).map((c) => c.id),
    ['robots-txt', 'robots-ai-agents', 'content-signals'],
  );
});

test('every fast check declares a decision class, and it is the one recorded in the catalogue', async (t) => {
  const result = await audit(t);
  assert.deepEqual(
    result.checks.map((c) => [c.id, c.decisionClass]),
    [
      ['robots-txt', 'bestPractice'],
      ['robots-ai-agents', 'provenBlocker'],
      ['content-signals', 'emergingConvention'],
      ['sitemap', 'bestPractice'],
      ['llms-txt', 'emergingConvention'],
      ['llms-txt-links', 'conditional'],
      ['llms-txt-list-items', 'conditional'],
      ['agents-md', 'bestPractice'],
      ['mcp-discovery', 'conditional'],
      ['a2a-agent-card', 'conditional'],
      ['markdown-negotiation-home', 'provenBlocker'],
      ['markdown-negotiation-content', 'provenBlocker'],
      ['reading-budget-home', 'emergingConvention'],
      ['reading-budget-content', 'emergingConvention'],
      ['link-headers', 'bestPractice'],
    ],
  );
  assert.deepEqual(result.decisionClasses, {
    provenBlocker: 0,
    bestPractice: 0,
    conditional: 0,
    emergingConvention: 0,
  });
});

test('the class counts are the failing checks, tallied — nothing else', async (t) => {
  const result = await audit(t, 'no-llms');
  const failed = result.checks.filter((c) => c.status === 'fail');
  const expected = Object.fromEntries(DECISION_CLASSES.map((c) => [c, 0])) as Record<string, number>;
  for (const c of failed) expected[c.decisionClass as string] += 1;

  assert.deepEqual(result.decisionClasses, expected);
  assert.ok(failed.length > 0, 'the broken site should have produced findings');
  assert.equal(
    Object.values(result.decisionClasses ?? {}).reduce((a, b) => a + b, 0),
    failed.length,
    'every finding is counted exactly once',
  );
});

test('the reading budget is measured for the homepage and the content page from the fetches already made', async (t) => {
  const mock = await mockSite();
  t.after(() => mock.close());
  const result = await runFastAudit(mock.origin, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });

  for (const id of ['reading-budget-home', 'reading-budget-content']) {
    const row = check(result, id);
    assert.equal(row.status, 'not-applicable', row.observed);
    assert.match(row.observed, /^text: \d+% of all \d+ characters \(the whole page, shorter than 8,000\) is content \(the main element\); markdown: \d+% of all \d+ characters/);
    assert.equal(row.metric?.unit, 'score');
    assert.ok(row.metric && row.metric.value > 0 && row.metric.value < 100, `metric ${row.metric?.value}`);
    assert.equal(row.fix, undefined, 'a figure, not a finding');
    assert.equal(row.evidence.length, 2);
    assert.match(row.evidence[0].note ?? '', /main element starts at character \d+/);
    assert.match(row.evidence[1].note ?? '', /front matter/);
  }
  assert.equal(result.checks.find((c) => c.id === 'reading-budget-page'), undefined);
  assert.equal(mock.requests.filter((u) => u === '/').length, 2);
  assert.equal(mock.requests.filter((u) => u === POST_PATH).length, 3);
});

test('a page named past the origin gets its own row, and sixty links show up in it', async (t) => {
  const mock = await mockSite();
  t.after(() => mock.close());
  const result = await runFastAudit(`${mock.origin}${HEAVY_PATH}`, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });

  assert.equal(result.target.origin, mock.origin, 'the audited unit is still the site');
  const named = check(result, 'reading-budget-page');
  const home = check(result, 'reading-budget-home');
  assert.equal(named.status, 'not-applicable', named.observed);
  assert.ok(named.metric && home.metric && named.metric.value < home.metric.value, `${named.metric?.value} vs ${home.metric?.value}`);
  assert.match(named.observed, /markdown: \d+% of all/);
  assert.match(named.evidence[1].note ?? '', /1 navigation list set aside/);
  assert.deepEqual(mock.requests.filter((u) => u === HEAVY_PATH).length, 2);
  const ids = result.checks.map((c) => c.id);
  assert.equal(ids.indexOf('reading-budget-page'), ids.indexOf('reading-budget-content') + 1);
  assert.equal(ids.indexOf('link-headers'), ids.indexOf('reading-budget-page') + 1);
});

test('naming the content page, or a page that is not there, is said rather than measured twice', async (t) => {
  const mock = await mockSite();
  t.after(() => mock.close());
  const policy = { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 };

  const same = await runFastAudit(`${mock.origin}${POST_PATH}`, { policy });
  const already = check(same, 'reading-budget-page');
  assert.equal(already.status, 'not-applicable');
  assert.match(already.observed, /already measured/);
  assert.equal(mock.requests.filter((u) => u === POST_PATH).length, 3, 'not fetched again');

  const missing = await runFastAudit(`${mock.origin}/nowhere/`, { policy });
  const gone = check(missing, 'reading-budget-page');
  assert.equal(gone.status, 'error');
  assert.match(gone.observed, /returned 404/);
});

test('a page with no main or article measures as no content, and says so', async (t) => {
  const mock = await mockSite('agents-md-html');
  t.after(() => mock.close());
  const result = await runFastAudit(`${mock.origin}/agents.md`, {
    policy: { allowedPrivateHosts: ['127.0.0.1'], totalBudgetMs: 30_000 },
  });
  const row = check(result, 'reading-budget-page');
  assert.equal(row.status, 'not-applicable');
  assert.match(row.observed, /^text: no main or article element/);
  assert.equal(row.metric?.value, 0);
});
