import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  CheckBroken,
  CheckDisallowed,
  CheckUnavailable,
  DEFAULT_VIEWPORT,
  parseViewport,
  runChecks,
  validateVerifyBlock,
  type CheckRunner,
  type VerifyCheck,
  type Viewport,
} from '../../src/lib/verify-checks.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';
import { AUDIT_USER_AGENT } from '../../src/lib/agent-audit/safe-fetch.js';
import { ORIGIN } from '../helpers/finding-fixtures.js';

const FEED = '<rss><channel><link>https://www.mattpyle.com/changelog/</link><item><link>https://www.mattpyle.com/changelog/a/</link></item></channel></rss>';

const verifyIn = (yaml: string): unknown => parseFrontmatter(`---\n${yaml}\n---\n`).data.verify;

let server: http.Server;
let origin: string;
const seen: { url: string; accept: string; agent: string }[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? '', accept: String(req.headers.accept ?? ''), agent: String(req.headers['user-agent'] ?? '') });
    const wantsMarkdown = String(req.headers.accept ?? '').includes('text/markdown');
    if (req.url === '/audit/') {
      res.writeHead(200, { 'Content-Type': 'text/html', Link: '</audit.md>; rel="alternate"; type="text/markdown"' });
      res.end('<html><head><link rel="alternate" type="text/markdown" href="/audit.md"></head><body>Audit</body></html>');
    } else if (req.url === '/about/' && wantsMarkdown) {
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' });
      res.end('# About\n\n[Temporal](https://temporal.io/)\n');
    } else if (req.url === '/about/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><a href="https://temporal.io/">Temporal (opens in a new tab)</a></body></html>');
    } else if (req.url === '/changelog/rss.xml') {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(FEED);
    } else if (req.url === '/old/') {
      res.writeHead(308, { Location: '/about/' });
      res.end();
    } else if (req.url === '/down/') {
      res.writeHead(503);
      res.end('deploying');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><body>Not found</body></html>');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function fakeProbe(answers: (url: string, expression: string) => unknown) {
  const asked: { url: string; expression: string }[] = [];
  const sizes: Viewport[] = [];
  let opened = 0;
  let closed = 0;
  const runner: Pick<CheckRunner, 'openProbe'> = {
    openProbe: async () => {
      opened++;
      return {
        evaluate: async (url, expression, viewport) => {
          asked.push({ url, expression });
          sizes.push(viewport);
          return answers(url, expression);
        },
        close: async () => {
          closed++;
        },
      };
    },
  };
  return { runner, asked, sizes, counts: () => ({ opened, closed }) };
}

const noBrowser: Pick<CheckRunner, 'openProbe'> = {
  openProbe: async () => {
    throw new Error('a fetch kind must not open a browser');
  },
};

async function run(checks: VerifyCheck[], probe: Pick<CheckRunner, 'openProbe'> = noBrowser) {
  return runChecks(checks, { fetch, userAgent: 'steward-test/1', ...probe });
}

const check = (path: string, kind: VerifyCheck['kind'], expect: unknown): VerifyCheck => ({ url: `${origin}${path}`, kind, expect });

const GOOD: VerifyCheck[] = [
  { url: `${ORIGIN}/steward.md`, kind: 'text', expect: { count: 0, of: 'data-astro-cid' } },
  { url: `${ORIGIN}/`, kind: 'selector', expect: { selector: 'footer nav', attribute: 'aria-label', equals: 'Footer' } },
];

test('a block of known kinds on the production origin is admitted, and an empty one too', () => {
  assert.deepEqual(validateVerifyBlock(GOOD, ORIGIN), { checks: GOOD, problems: [] });
  assert.deepEqual(validateVerifyBlock([], ORIGIN), { checks: [], problems: [] });
  const every: VerifyCheck[] = [
    { url: `${ORIGIN}/x/`, kind: 'status', expect: 404 },
    { url: `${ORIGIN}/`, kind: 'header', expect: { name: 'link', contains: 'text/markdown' } },
    { url: `${ORIGIN}/`, kind: 'header', expect: { name: 'x-robots-tag', absent: true } },
    { url: `${ORIGIN}/`, kind: 'text', expect: { contains: 'Matt' } },
    { url: `${ORIGIN}/rss.xml`, kind: 'text', expect: { capture: '<link>([^<]*)</link>', equals: `${ORIGIN}/` } },
    { url: `${ORIGIN}/about/`, kind: 'markdown', expect: { count: 0, of: 'opens in a new tab' } },
    { url: `${ORIGIN}/`, kind: 'selector', expect: { selector: 'h1', count: 1 } },
    { url: `${ORIGIN}/`, kind: 'selector', expect: { selector: 'h1', text: 'Matt Pyle' } },
    { url: `${ORIGIN}/`, kind: 'js', expect: { expression: 'document.title', equals: 'Matt Pyle' } },
  ];
  assert.deepEqual(validateVerifyBlock(every, ORIGIN).problems, []);
});

test('a block is refused for an unknown kind, a URL off the production origin, or a malformed expect', () => {
  const refused = (raw: unknown, pattern: RegExp) => {
    const result = validateVerifyBlock(raw, ORIGIN);
    assert.match(result.problems.join('; '), pattern);
    assert.deepEqual(result.checks, [], 'a refused block yields nothing to run');
  };
  refused('curl -s https://www.mattpyle.com/', /not a list/);
  refused([{ url: `${ORIGIN}/`, kind: 'shell', expect: 'rm -rf .' }], /unknown kind "shell"/);
  refused([{ url: 'https://example.com/', kind: 'status', expect: 200 }], /names https:\/\/example\.com, not the production origin/);
  refused([{ url: 'https://www.mattpyle.com.evil.test/', kind: 'status', expect: 200 }], /not the production origin/);
  refused([{ url: 'https://www.mattpyle.com@evil.test/', kind: 'status', expect: 200 }], /not the production origin/);
  refused([{ url: 'http://www.mattpyle.com/', kind: 'status', expect: 200 }], /not the production origin/);
  refused([{ url: '/about/', kind: 'status', expect: 200 }], /no full URL/);
  refused([{ url: `${ORIGIN}/`, kind: 'status', expect: 'ok' }], /not an HTTP status code/);
  refused([{ url: `${ORIGIN}/`, kind: 'text', expect: { capture: '(', equals: 'x' } }], /not a regular expression/);
  refused([{ url: `${ORIGIN}/`, kind: 'text', expect: { contains: 'a', count: 1 } }], /none of/);
  refused([{ url: `${ORIGIN}/`, kind: 'js', expect: { expression: 'document.title' } }], /not \{expression, equals\}/);
  refused([{ url: `${ORIGIN}/`, kind: 'status', expect: 200, command: 'curl' }], /not \{url, kind, expect\}/);
  refused([...GOOD, { url: 'https://example.com/', kind: 'status', expect: 200 }], /verify check 3/);
  refused(Array.from({ length: 13 }, () => GOOD[0]), /13 checks, over 12/);
});

test('a selector or js check may name a viewport, and keeps it', () => {
  const phone: VerifyCheck[] = [
    { url: `${ORIGIN}/`, kind: 'js', expect: { expression: 'innerWidth', equals: 390 }, viewport: '390x844' },
    { url: `${ORIGIN}/`, kind: 'selector', expect: { selector: '.nav-more', count: 1 }, viewport: '1280x800' },
  ];
  assert.deepEqual(validateVerifyBlock(phone, ORIGIN), { checks: phone, problems: [] });
  const raw = verifyIn(`verify:\n  - url: "${ORIGIN}/"\n    kind: "js"\n    expect: {expression: "innerWidth", equals: 390}\n    viewport: 390x844\n`);
  assert.equal(validateVerifyBlock(raw, ORIGIN).checks[0].viewport, '390x844');
  assert.ok(!('viewport' in validateVerifyBlock(GOOD, ORIGIN).checks[1]), 'a check with none gets none');
});

test('a viewport on a status, header, text or markdown check is refused', () => {
  const fetchKinds: [VerifyCheck['kind'], unknown][] = [
    ['status', 200],
    ['header', { name: 'link', contains: 'text/markdown' }],
    ['text', { contains: 'Matt' }],
    ['markdown', { contains: 'Matt' }],
  ];
  for (const [kind, expect] of fetchKinds) {
    const result = validateVerifyBlock([{ url: `${ORIGIN}/`, kind, expect, viewport: '390x844' }], ORIGIN);
    assert.deepEqual(result.problems, [`verify check 1 (${kind}): a viewport applies to selector and js checks only`]);
    assert.deepEqual(result.checks, []);
  }
});

test('a text or markdown check may name the status it expects, and keeps it', () => {
  const errors: VerifyCheck[] = [
    { url: `${ORIGIN}/writing/webmcp/`, kind: 'text', expect: { count: 0, of: 'moved' }, status: 404 },
    { url: [`${ORIGIN}/a/`, `${ORIGIN}/b/`], kind: 'markdown', expect: { contains: 'x' }, status: 410 },
  ];
  assert.deepEqual(validateVerifyBlock(errors, ORIGIN), { checks: errors, problems: [] });
  const raw = verifyIn(`verify:
  - url: "${ORIGIN}/x/"
    kind: "text"
    expect: {contains: "x"}
    status: 400
`);
  assert.equal(validateVerifyBlock(raw, ORIGIN).checks[0].status, 400);
  assert.ok(!('status' in validateVerifyBlock(GOOD, ORIGIN).checks[0]), 'a check with none gets none');
});

test('a status on any other kind is refused, and so is one that is not an HTTP status', () => {
  const others: [VerifyCheck['kind'], unknown][] = [
    ['status', 200],
    ['header', { name: 'link', contains: 'text/markdown' }],
    ['selector', { selector: 'h1', count: 1 }],
    ['js', { expression: 'document.title', equals: 'x' }],
  ];
  for (const [kind, expect] of others) {
    const result = validateVerifyBlock([{ url: `${ORIGIN}/`, kind, expect, status: 404 }], ORIGIN);
    assert.deepEqual(result.problems, [`verify check 1 (${kind}): a status applies to text and markdown checks only`]);
    assert.deepEqual(result.checks, []);
  }
  for (const status of [99, 600, 404.5, '404', null, true]) {
    const result = validateVerifyBlock([{ url: `${ORIGIN}/`, kind: 'text', expect: { contains: 'x' }, status }], ORIGIN);
    assert.match(result.problems.join('; '), /verify check 1 \(text\): status .* is not an HTTP status code, 100 to 599/, String(status));
  }
  const both = validateVerifyBlock([{ url: `${ORIGIN}/`, kind: 'text', expect: { contains: 'x' }, status: 404, viewport: '390x844' }], ORIGIN);
  assert.match(both.problems.join('; '), /is not \{url, kind, expect\}/);
});

test('a malformed viewport is refused', () => {
  for (const viewport of ['390', '390X844', '390 x 844', ' 390x844', '390x844px', 'phone', '50x844', '390x5000', '0390x844', 390, null, '']) {
    const result = validateVerifyBlock(
      [{ url: `${ORIGIN}/`, kind: 'js', expect: { expression: 'innerWidth', equals: 390 }, viewport }],
      ORIGIN,
    );
    assert.match(result.problems.join('; '), /verify check 1 \(js\): viewport .* is not "<width>x<height>", each 100 to 4096/, String(viewport));
    assert.deepEqual(result.checks, []);
  }
  assert.deepEqual(parseViewport('390x844'), { width: 390, height: 844 });
  assert.deepEqual(parseViewport(DEFAULT_VIEWPORT), { width: 1280, height: 800 });
});

const PAGES = ['/writing/a/', '/writing/b/', '/writing/c/'].map((path) => `${ORIGIN}${path}`);

test('a status, header, text or markdown check may name a list of URLs, and keeps it', () => {
  const lists: VerifyCheck[] = [
    { url: PAGES, kind: 'header', expect: { name: 'link', contains: 'text/markdown' } },
    { url: PAGES, kind: 'status', expect: 200 },
    { url: PAGES, kind: 'text', expect: { contains: 'Matt' } },
    { url: [PAGES[0]], kind: 'markdown', expect: { contains: '# ' } },
    { url: Array.from({ length: 20 }, (_, i) => `${ORIGIN}/writing/${i}/`), kind: 'status', expect: 200 },
  ];
  assert.deepEqual(validateVerifyBlock(lists, ORIGIN), { checks: lists, problems: [] });
  const yaml = ['verify:', '  - url:', ...PAGES.map((url) => `      - "${url}"`), '    kind: "header"', '    expect: {name: "link", contains: "text/markdown"}'].join('\n');
  assert.deepEqual(validateVerifyBlock(verifyIn(yaml), ORIGIN).checks, [lists[0]]);
});

test('a single-string url stays a string, beside a check that lists several', () => {
  const raw = verifyIn(`verify:\n  - url: "${ORIGIN}/steward.md"\n    kind: "status"\n    expect: 200\n  - url: ["${PAGES[0]}", "${PAGES[1]}"]\n    kind: "status"\n    expect: 200\n`);
  assert.deepEqual(
    validateVerifyBlock(raw, ORIGIN).checks.map((check) => check.url),
    [`${ORIGIN}/steward.md`, [PAGES[0], PAGES[1]]],
  );
});

test('a list of URLs is refused when empty, over 20, off the production origin, or on a browser kind', () => {
  const refused = (url: unknown, kind: VerifyCheck['kind'], expect: unknown, ...problems: string[]) => {
    const result = validateVerifyBlock([{ url, kind, expect }], ORIGIN);
    assert.deepEqual(result.problems, problems);
    assert.deepEqual(result.checks, []);
  };
  const header = { name: 'link', contains: 'text/markdown' };
  refused([], 'header', header, 'verify check 1 has an empty list of URLs');
  refused(Array.from({ length: 21 }, (_, i) => `${ORIGIN}/writing/${i}/`), 'header', header, 'verify check 1 lists 21 URLs, over 20');
  refused(
    [PAGES[0], 'https://example.com/writing/b/', PAGES[2]],
    'header',
    header,
    'verify check 1 URL 2 names https://example.com, not the production origin https://www.mattpyle.com',
  );
  refused([PAGES[0], '/writing/b/', 7], 'header', header, 'verify check 1 URL 2 is not a full URL', 'verify check 1 URL 3 is not a full URL');
  refused(PAGES, 'selector', { selector: 'h1', count: 1 }, 'verify check 1 (selector): a list of URLs applies to status, header, text and markdown checks only');
  refused(PAGES, 'js', { expression: 'document.title', equals: 'x' }, 'verify check 1 (js): a list of URLs applies to status, header, text and markdown checks only');
});

test('a list check counts as one check toward the cap of twelve', () => {
  const twelve = Array.from({ length: 12 }, () => ({ url: PAGES, kind: 'status', expect: 200 }));
  assert.deepEqual(validateVerifyBlock(twelve, ORIGIN).problems, []);
  assert.match(validateVerifyBlock([...twelve, twelve[0]], ORIGIN).problems.join('; '), /13 checks, over 12/);
});

test('status: the code of a GET that follows no redirect', async () => {
  const rows = await run([check('/audit/', 'status', 200), check('/old/', 'status', 308), check('/nowhere/', 'status', 200)]);
  assert.deepEqual(rows.map((r) => [r.pass, r.expected, r.measured]), [
    [true, 'status 200', 'status 200'],
    [true, 'status 308', 'status 308'],
    [false, 'status 200', 'status 404'],
  ]);
  assert.equal(seen.at(-1)!.agent, 'steward-test/1', 'the request names who is asking');
});

test('header: contains, equals and absent, with the measured value', async () => {
  const rows = await run([
    check('/audit/', 'header', { name: 'link', contains: 'text/markdown' }),
    check('/audit/', 'header', { name: 'Link', equals: '</audit.md>' }),
    check('/audit/', 'header', { name: 'x-robots-tag', absent: true }),
    check('/about/', 'header', { name: 'link', contains: 'text/markdown' }),
  ]);
  assert.deepEqual(rows.map((r) => r.pass), [true, false, true, false]);
  assert.equal(rows[1].measured, '"</audit.md>; rel=\\"alternate\\"; type=\\"text/markdown\\""');
  assert.equal(rows[3].measured, 'absent');
});

test('text: contains, a count of a literal string, and a captured value', async () => {
  const rows = await run([
    check('/audit/', 'text', { count: 1, of: 'rel="alternate" type="text/markdown"' }),
    check('/about/', 'text', { count: 0, of: 'opens in a new tab' }),
    check('/audit/', 'text', { contains: 'Audit' }),
    check('/changelog/rss.xml', 'text', { capture: '<link>([^<]*)</link>', equals: 'https://www.mattpyle.com/changelog/' }),
    check('/changelog/rss.xml', 'text', { capture: '<link>([^<]*)</link>', equals: 'https://www.mattpyle.com/' }),
    check('/changelog/rss.xml', 'text', { capture: '<title>([^<]*)</title>', equals: 'Changelog' }),
    check('/nowhere/', 'text', { count: 0, of: 'opens in a new tab' }),
  ]);
  assert.deepEqual(rows.map((r) => r.pass), [true, false, true, true, false, false, false]);
  assert.equal(rows[1].expected, '0 occurrences of "opens in a new tab"');
  assert.equal(rows[1].measured, '1 occurrences');
  assert.equal(rows[4].measured, '"https://www.mattpyle.com/changelog/"');
  assert.equal(rows[5].measured, 'no match');
  assert.equal(rows[6].measured, 'status 404', 'a string absent from an error page is not a pass');
});

test('markdown: the negotiated body, and a fail when the answer is not markdown', async () => {
  const rows = await run([
    check('/about/', 'markdown', { count: 0, of: 'opens in a new tab' }),
    check('/about/', 'markdown', { contains: '[Temporal](https://temporal.io/)' }),
    check('/audit/', 'markdown', { contains: 'Audit' }),
  ]);
  assert.deepEqual(rows.map((r) => r.pass), [true, true, false]);
  assert.equal(rows[2].measured, 'content-type "text/html", not markdown');
  assert.equal(seen.at(-1)!.accept, 'text/markdown');
});

test('markdown: a long content-type is clipped like every other measured value', async () => {
  const type = `text/html; ${'q'.repeat(5_000)}`;
  const [row] = await runChecks([{ url: 'https://temporal.io/x', kind: 'markdown', expect: { contains: 'x' } }], {
    fetch: (async () => new Response('# x', { status: 200, headers: { 'content-type': type } })) as typeof fetch,
    userAgent: 'steward-test/1',
    ...noBrowser,
  });
  assert.equal(row.pass, false);
  assert.ok(row.measured.length < 330, `${row.measured.length} characters`);
  assert.match(row.measured, /^content-type "text\/html; q+…, not markdown$/);
});

test('text and markdown: a declared status passes the body judgement on that status and fails on any other', async () => {
  const rows = await run([
    { ...check('/nowhere/', 'text', { contains: 'Not found' }), status: 404 },
    { ...check('/nowhere/', 'text', { count: 0, of: 'moved' }), status: 404 },
    { ...check('/audit/', 'text', { contains: 'Audit' }), status: 404 },
    { ...check('/nowhere/', 'text', { contains: 'Absent string' }), status: 404 },
    { ...check('/nowhere/', 'markdown', { contains: 'x' }), status: 404 },
    check('/nowhere/', 'text', { contains: 'Not found' }),
    { ...check('/audit/', 'text', { contains: 'Audit' }), status: 200 },
  ]);
  assert.deepEqual(rows.map((r) => r.pass), [true, true, false, false, false, false, true]);
  assert.equal(rows[0].expected, 'contains "Not found", on status 404');
  assert.equal(rows[2].measured, 'status 200', 'a page that answers 200 where an error was declared fails on the status');
  assert.equal(rows[3].measured, '0 occurrences', 'the body is still judged on the declared status');
  assert.equal(rows[4].measured, 'content-type "text/html", not markdown');
  assert.equal(rows[5].measured, 'status 404', 'a check without a status still fails on a 404');
  assert.equal(rows[5].expected, 'contains "Not found"', 'the default names no status');
});

test('a list of URLs under one declared status names each URL that answers another', async () => {
  const [row] = await run([{ url: [`${origin}/nowhere/`, `${origin}/audit/`], kind: 'text', expect: { contains: 'Not found' }, status: 404 }]);
  assert.equal(row.pass, false);
  assert.match(row.measured, /^1 of 2 pass; failed: .*\/audit\/ \(status 200\)$/);
});

test('selector: a count, a text and an attribute, each as one expression in the page', async () => {
  const probe = fakeProbe((_url, expression) => {
    if (expression.includes('.length')) return 1;
    if (expression.includes('textContent')) return 'Matt Pyle';
    return expression.includes('"footer nav"') ? 'Footer' : null;
  });
  const rows = await run(
    [
      check('/', 'selector', { selector: 'footer nav', count: 1 }),
      check('/', 'selector', { selector: 'h1', text: 'Matt Pyle' }),
      check('/', 'selector', { selector: 'footer nav', attribute: 'aria-label', equals: 'Footer' }),
      check('/', 'selector', { selector: 'footer nav', attribute: 'aria-label', equals: 'Social links' }),
      check('/', 'selector', { selector: 'nav[aria-label="Social links"]', attribute: 'aria-label', equals: 'Social links' }),
    ],
    probe.runner,
  );
  assert.deepEqual(rows.map((r) => r.pass), [true, true, true, false, false]);
  assert.equal(rows[3].expected, '"footer nav" has aria-label="Social links"');
  assert.equal(rows[3].measured, '"Footer"');
  assert.equal(rows[4].measured, 'no element matches');
  assert.equal(probe.asked[4].expression.includes('document.querySelector("nav[aria-label=\\"Social links\\"]")'), true);
  assert.deepEqual(probe.counts(), { opened: 1, closed: 1 }, 'one browser for the block, closed at the end');
});

test('js: the expression as written, compared as a JSON value', async () => {
  const probe = fakeProbe((_url, expression) =>
    expression === 'names()' ? ['rss', 'github'] : expression === 'document.title' ? 'Matt Pyle' : null,
  );
  const rows = await run(
    [
      check('/', 'js', { expression: 'names()', equals: ['rss', 'github'] }),
      check('/', 'js', { expression: 'names()', equals: ['github', 'rss'] }),
      check('/', 'js', { expression: 'document.title', equals: 'Matt Pyle' }),
    ],
    probe.runner,
  );
  assert.deepEqual(rows.map((r) => r.pass), [true, false, true]);
  assert.equal(rows[1].measured, '["rss","github"]');
  assert.deepEqual(probe.asked.map((a) => a.url), [`${origin}/`, `${origin}/`, `${origin}/`]);
});

test('a browser check opens its page at its viewport, or at 1280x800, and its row names the size', async () => {
  const probe = fakeProbe((_url, expression) => (expression === 'innerWidth' ? 390 : 1));
  const rows = await run(
    [
      { ...check('/', 'js', { expression: 'innerWidth', equals: 390 }), viewport: '390x844' },
      check('/', 'selector', { selector: 'h1', count: 1 }),
      check('/audit/', 'status', 200),
    ],
    probe.runner,
  );
  assert.deepEqual(probe.sizes, [
    { width: 390, height: 844 },
    { width: 1280, height: 800 },
  ]);
  assert.deepEqual(rows.map((r) => r.viewport), ['390x844', DEFAULT_VIEWPORT, undefined]);
  assert.ok(!('viewport' in rows[2]), 'a fetch row carries no viewport');
});

test('a list check passes when every URL passes, and its row says how many', async () => {
  const urls = [`${origin}/audit/`, `${origin}/audit/`];
  const [row] = await run([{ url: urls, kind: 'header', expect: { name: 'link', contains: 'text/markdown' } }]);
  assert.deepEqual(row, {
    n: 1,
    url: urls,
    kind: 'header',
    pass: true,
    expected: 'link contains "text/markdown"',
    measured: '2 of 2 pass',
  });
});

test('a list check fails when any URL fails, and its row names each failed URL with its measured value', async () => {
  const urls = [`${origin}/audit/`, `${origin}/about/`, `${origin}/nowhere/`];
  const rows = await run([
    { url: urls, kind: 'header', expect: { name: 'link', contains: 'text/markdown' } },
    { url: urls, kind: 'status', expect: 200 },
    check('/audit/', 'status', 200),
  ]);
  assert.equal(rows[0].pass, false);
  assert.equal(rows[0].measured, `1 of 3 pass; failed: ${origin}/about/ (absent), ${origin}/nowhere/ (absent)`);
  assert.equal(rows[1].measured, `2 of 3 pass; failed: ${origin}/nowhere/ (status 404)`);
  assert.deepEqual(rows[1].url, urls, 'the row carries the list as written');
  assert.equal(rows[2].url, `${origin}/audit/`, 'a single-URL row keeps its string');
  assert.equal(rows[2].measured, 'status 200');
  await assert.rejects(run([{ url: [`${origin}/audit/`, `${origin}/down/`], kind: 'text', expect: { contains: 'x' } }]), CheckUnavailable);
});

test('a check that cannot be measured throws, and is never a failed row', async () => {
  await assert.rejects(run([check('/down/', 'text', { count: 0, of: 'x' })]), CheckUnavailable);
  await assert.rejects(run([{ url: 'http://127.0.0.1:1/', kind: 'status', expect: 200 }]), CheckUnavailable);
  assert.equal((await run([check('/down/', 'status', 503)]))[0].pass, true);

  const probe = fakeProbe(() => {
    throw new CheckBroken('the expression threw');
  });
  await assert.rejects(run([check('/', 'js', { expression: 'nope(', equals: 1 })], probe.runner), CheckBroken);
  assert.deepEqual(probe.counts(), { opened: 1, closed: 1 }, 'the browser is closed on a throw too');
});

function siteWith(pages: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetcher = (async (url: string | URL) => {
    asked.push(String(url));
    return pages[String(url)]?.() ?? new Response('<p>page</p>', { status: 200, headers: { 'content-type': 'text/html' } });
  }) as typeof fetch;
  const measure = (checks: VerifyCheck[], openProbe = noBrowser.openProbe) =>
    runChecks(checks, { fetch: fetcher, openProbe, userAgent: AUDIT_USER_AGENT });
  return { asked, measure };
}

const A = 'https://a.example';
const B = 'https://b.example';
const status = (url: string | string[]): VerifyCheck => ({ url, kind: 'status', expect: 200 });
const rules = (text: string) => () => new Response(text, { status: 200, headers: { 'content-type': 'text/plain' } });
const REFUSED = rules('User-agent: *\nAllow: /\n\nUser-agent: steward-audit\nDisallow: /\n');

test('a site that disallows steward-audit gets one robots.txt request, and neither a fetch nor a browser', async () => {
  const { asked, measure } = siteWith({ [`${A}/robots.txt`]: REFUSED });
  const browser = fakeProbe(() => 1);
  await assert.rejects(
    measure([status(`${A}/x`), { url: `${A}/y`, kind: 'selector', expect: { selector: 'h1', count: 1 } }], browser.runner.openProbe),
    (err: Error) =>
      err instanceof CheckDisallowed &&
      err.message ===
        `not checked, and no page was requested: check 1: ${A}/robots.txt disallows ${A}/x to steward-audit ("Disallow: /"); ` +
          `check 2: ${A}/robots.txt disallows ${A}/y to steward-audit ("Disallow: /")`,
  );
  assert.deepEqual(asked, [`${A}/robots.txt`]);
  assert.equal(browser.counts().opened, 0);
});

test('one disallowed URL, its query included, stops the run before any page, and only the refused check is named', async () => {
  const { asked, measure } = siteWith({ [`${B}/robots.txt`]: rules('User-agent: *\nDisallow: /*?view=\n') });
  await assert.rejects(measure([status(`${A}/x`), status([`${B}/ok`, `${B}/x?view=runs`])]), (err: Error) => {
    assert.ok(err instanceof CheckDisallowed);
    assert.match(err.message, /check 2: .*\/x\?view=runs to steward-audit/);
    assert.doesNotMatch(err.message, /check 1:|\/ok/);
    return true;
  });
  assert.deepEqual(asked, [`${A}/robots.txt`, `${B}/robots.txt`]);
});

test('robots.txt is read once per origin, is itself always allowed, and rules for another agent change nothing', async () => {
  const { asked, measure } = siteWith({ [`${A}/robots.txt`]: rules('User-agent: GPTBot\nDisallow: /\n') });
  const rows = await measure([status(`${A}/x`), status([`${A}/y`, `${B}/z`])]);
  assert.deepEqual(rows.map((row) => row.pass), [true, true]);
  assert.deepEqual(asked, [`${A}/robots.txt`, `${B}/robots.txt`, `${A}/x`, `${A}/y`, `${B}/z`]);

  const refusing = siteWith({ [`${A}/robots.txt`]: REFUSED });
  assert.equal((await refusing.measure([status(`${A}/robots.txt`)]))[0].pass, true);
});

test('a redirect to a disallowed URL is not followed', async () => {
  const { asked, measure } = siteWith({
    [`${A}/old`]: () => new Response(null, { status: 308, headers: { location: `${B}/new` } }),
    [`${B}/robots.txt`]: REFUSED,
  });
  await assert.rejects(measure([{ url: `${A}/old`, kind: 'text', expect: { contains: 'page' } }]), CheckDisallowed);
  assert.deepEqual(asked, [`${A}/robots.txt`, `${A}/old`, `${B}/robots.txt`]);
});

test('a robots.txt that answers 5xx leaves the checks unavailable, and one that answers 4xx allows them', async () => {
  const down = siteWith({ [`${A}/robots.txt`]: () => new Response('', { status: 503 }) });
  await assert.rejects(down.measure([status(`${A}/x`)]), CheckUnavailable);
  assert.deepEqual(down.asked, [`${A}/robots.txt`]);

  const missing = siteWith({ [`${A}/robots.txt`]: () => new Response('', { status: 404 }) });
  assert.equal((await missing.measure([status(`${A}/x`)]))[0].pass, true);
});

const SITE = 'https://temporal.io';
const HOSTS = ['temporal.io', 'docs.temporal.io', 'learn.temporal.io', 'trust.temporal.io'];

test('a check on any declared host is admitted over https', () => {
  const raw = [
    { url: 'https://temporal.io/llms.txt', kind: 'text', expect: { contains: 'x' } },
    { url: 'https://docs.temporal.io/develop', kind: 'status', expect: 200 },
    { url: ['https://learn.temporal.io/a', 'https://trust.temporal.io/b'], kind: 'header', expect: { name: 'link', absent: true } },
    { url: 'https://docs.temporal.io/setup', kind: 'selector', expect: { selector: 'h1', count: 1 } },
  ];
  assert.deepEqual(validateVerifyBlock(raw, SITE, HOSTS), { checks: raw, problems: [] });
});

test('a check on an undeclared host, over http, or on another port is refused', () => {
  for (const url of [
    'https://evil.example/x',
    'https://api.temporal.io/x',
    'http://docs.temporal.io/x',
    'https://docs.temporal.io:8443/x',
  ]) {
    const { checks, problems } = validateVerifyBlock([{ url, kind: 'status', expect: 200 }], SITE, HOSTS);
    assert.deepEqual(checks, [], url);
    assert.equal(problems.length, 1, url);
    assert.match(problems[0], /none of the site's origins/, url);
  }
});

test('without declared hosts only the site origin is admitted, as before', () => {
  const docs = validateVerifyBlock([{ url: 'https://docs.temporal.io/x', kind: 'status', expect: 200 }], SITE);
  assert.match(docs.problems[0], /not the production origin https:\/\/temporal\.io/);
  const own = [{ url: `${ORIGIN}/`, kind: 'status', expect: 200 }];
  assert.deepEqual(validateVerifyBlock(own, ORIGIN, []), { checks: own, problems: [] });
});
