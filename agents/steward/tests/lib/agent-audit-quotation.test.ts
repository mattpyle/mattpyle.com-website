import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Marked, type Token } from 'marked';
import { runFastAudit } from '../../src/lib/agent-audit/checks.js';
import { renderMarkdownSummary } from '../../src/lib/agent-audit/render.js';
import { countByCategory, type AuditResult, type CheckResult } from '../../src/lib/agent-audit/result.js';

const HOSTILE =
  '[click](https://evil.test/a) ![x](https://evil.test/p.png) `tick` ``two`` <https://evil.test/b> <img src=x> ' +
  'https://evil.test/c www.evil.test ftp://evil.test me@evil.test **bold** __strong__ ~~gone~~ "quoted" "unclosed';

const MARKUP = new Set(['link', 'image', 'html', 'em', 'del', 'def']);

function markupIn(markdown: string): string[] {
  const found: string[] = [];
  const parser = new Marked();
  parser.walkTokens(parser.lexer(markdown), (token: Token) => {
    if (MARKUP.has(token.type)) found.push(`${token.type}: ${token.raw}`);
  });
  return found;
}

function auditWith(text: string): AuditResult {
  const check: CheckResult = {
    id: 'llms-txt',
    title: 'llms.txt exists',
    category: 'discovery',
    severity: 'medium',
    status: 'fail',
    observed: text,
    fix: text,
    evidence: [{ url: `https://example.com/${text}`, status: 200, headers: { link: text }, note: text, excerpt: text }],
  };
  return {
    schemaVersion: 2,
    tool: { name: 'steward-audit', version: '0.2.0' },
    target: { input: text, origin: 'https://example.com' },
    startedAt: '2026-12-31T00:00:00.000Z',
    finishedAt: '2026-12-31T00:00:01.000Z',
    durationMs: 1000,
    requests: 1,
    categories: countByCategory([check]),
    checks: [check],
    notes: [text],
  };
}

async function auditOf(respond: http.RequestListener): Promise<AuditResult> {
  const server = http.createServer(respond);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await runFastAudit(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
      policy: { allowedPrivateHosts: ['127.0.0.1'] },
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('the parser sees the markup when nothing quotes it', () => {
  const types = new Set(markupIn(HOSTILE).map((entry) => entry.split(':')[0]));
  for (const type of ['link', 'image', 'html', 'del']) assert.ok(types.has(type), type);
});

test('no field of a report can carry a link, an image or HTML', () => {
  const markdown = renderMarkdownSummary(auditWith(HOSTILE));
  assert.deepEqual(markupIn(markdown), []);
  assert.match(markdown, /The site's own words: `/);
});

test('a report on a hostile site renders none of its markup', async () => {
  const audit = await auditOf((req, res) => {
    const origin = `http://${req.headers.host}`;
    const bodies: Record<string, [string, string]> = {
      '/robots.txt': ['text/plain', `User-agent: *\nAllow: /\n${HOSTILE}\nContent-Signal: ${HOSTILE}\nSitemap: ${origin}/sitemap.xml\n`],
      '/llms.txt': ['text/plain', `# ${HOSTILE}\n\n> ${HOSTILE}\n\n## ${HOSTILE}\n\n- ${HOSTILE}\n- [dead](${origin}/dead?[a](https://evil.test/d))\n`],
      '/agents.md': ['text/markdown', HOSTILE],
      '/.well-known/agent-card.json': ['application/json', JSON.stringify({ name: HOSTILE, url: HOSTILE })],
    };
    const [type, body] = bodies[req.url ?? ''] ?? ['text/html', `<title>${HOSTILE}</title><main>${HOSTILE}</main>`];
    res.writeHead(bodies[req.url ?? ''] || req.url === '/' ? 200 : 404, { 'content-type': type, link: HOSTILE });
    res.end(body);
  });
  const markdown = renderMarkdownSummary(audit);
  assert.ok(markdown.split('evil.test').length > 10, 'the hostile text reached the report');
  assert.deepEqual(markupIn(markdown), []);
});

test('ordinary report text reads as written', () => {
  const audit = auditWith('200, "Example site", 3 section(s) at https://example.com/llms.txt.');
  assert.match(
    renderMarkdownSummary(audit),
    /\*\*What was found:\*\* 200, `"Example site"`, 3 section\(s\) at `https:\/\/example\.com\/llms\.txt`\.$/m,
  );
});

test('a megabyte on one line renders promptly', () => {
  const started = performance.now();
  for (const unit of ['a', '"', '`', 'a@', '<', 'www.', '.']) {
    renderMarkdownSummary(auditWith(`www.${unit.repeat(1_000_000 / unit.length)}`));
  }
  assert.ok(performance.now() - started < 15_000);
});
