import assert from 'node:assert/strict';
import test from 'node:test';
import { sign } from 'web-bot-auth';
import { signerFromJWK } from 'web-bot-auth/crypto';
import middleware from '../middleware.ts';
import { parseHitField } from '../src/lib/agent-hits.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const edges = installOfflineEdges();

const ORIGIN = 'https://site.test';
const GPTBOT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)';
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const MARKDOWN = 'text/markdown';
const HTML = 'text/html,application/xhtml+xml';

/**
 * @param {string} path
 * @param {{ accept?: string, ua?: string, headers?: Record<string, string> }} [options]
 */
function send(path, { accept = HTML, ua = GPTBOT, headers = {} } = {}) {
  return middleware(new Request(`${ORIGIN}${path}`, { headers: { accept, 'user-agent': ua, ...headers } }));
}

/** @param {string} path */
function siblingAnswers(path, body = `# ${path}\n`) {
  edges.route(`${ORIGIN}${path}`, () => new Response(body, { headers: { 'Content-Type': 'text/markdown' } }));
}

async function recordedHits() {
  await edges.settle();
  return edges.storeCalls
    .flat()
    .filter(([name]) => name === 'HINCRBY')
    .map(([, , field]) => parseHitField(field))
    .filter(Boolean)
    .map(({ event, family, path }) => ({ event, family, path }));
}

/** @param {import('node:test').TestContext} t */
function captureLog(t) {
  return t.mock.method(console, 'log', () => {}).mock;
}

const loggedLines = (log) => log.calls.map((call) => String(call.arguments[0]));

test('a markdown request for an entry page gets the sibling body, counted as a markdown hit', async (t) => {
  const log = captureLog(t);
  siblingAnswers('/writing/hello-world.md', '# Hello\n');

  const response = await send('/writing/hello-world/', { accept: MARKDOWN });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(response.headers.get('vary'), 'Accept');
  assert.equal(response.headers.get('link'), `<${ORIGIN}/writing/hello-world/>; rel="canonical"`);
  assert.equal(await response.text(), '# Hello\n');
  assert.deepEqual(await recordedHits(), [{ event: 'markdown', family: 'gptbot', path: '/writing/hello-world' }]);
  assert.ok(loggedLines(log).some((line) => line.startsWith('[markdown] result="hit"')));
});

test('a markdown request whose sibling is missing falls through to the page, counted as a page hit', async (t) => {
  const log = captureLog(t);
  edges.route(`${ORIGIN}/writing/hello-world.md`, () => new Response('missing', { status: 404 }));

  const response = await send('/writing/hello-world/', { accept: MARKDOWN });

  assert.equal(response.headers.get('x-middleware-next'), '1');
  assert.equal(response.headers.get('link'), '</writing/hello-world.md>; rel="alternate"; type="text/markdown"');
  assert.deepEqual(await recordedHits(), [{ event: 'page', family: 'gptbot', path: '/writing/hello-world' }]);
  assert.ok(loggedLines(log).some((line) => line.startsWith('[markdown] result="miss"')));
});

test('a page read at its .md address passes through, counted as a markdown hit on the page', async (t) => {
  captureLog(t);
  for (const [address, path] of [
    ['/index.md', '/'],
    ['/about.md', '/about'],
    ['/writing/hello-world.md', '/writing/hello-world'],
  ]) {
    edges.storeCalls = [];
    const response = await send(address, { accept: '*/*' });
    assert.equal(response.headers.get('x-middleware-next'), '1', address);
    assert.deepEqual(await recordedHits(), [{ event: 'markdown', family: 'gptbot', path }], address);
  }
});

test('a negotiated read counts once when its own fetch of the .md address comes back through the middleware', async (t) => {
  captureLog(t);
  let returned = 0;
  edges.route(`${ORIGIN}/about.md`, async (url, init) => {
    returned += 1;
    const passed = await middleware(new Request(url, init));
    assert.equal(passed.headers.get('x-middleware-next'), '1');
    return new Response('# About\n', { headers: { 'Content-Type': 'text/markdown' } });
  });

  const response = await send('/about/', { accept: MARKDOWN });

  assert.equal(await response.text(), '# About\n');
  assert.equal(returned, 1);
  assert.deepEqual(await recordedHits(), [{ event: 'markdown', family: 'gptbot', path: '/about' }]);
});

test('a .md address that is no published page, or is not read, is not counted', async (t) => {
  captureLog(t);
  await send('/writing/no-such-post.md');
  await middleware(new Request(`${ORIGIN}/about.md`, { method: 'POST', headers: { 'user-agent': GPTBOT } }));
  assert.deepEqual(await recordedHits(), []);
});

test('a slash-less page redirects to the slash form with its query, and is not counted', async (t) => {
  captureLog(t);
  const response = await send('/about?from=test');

  assert.equal(response.status, 308);
  assert.equal(response.headers.get('location'), '/about/?from=test');
  assert.deepEqual(await recordedHits(), []);
});

test('a POST to a slash-less path passes through to the page instead of a 308 the client must follow', async (t) => {
  captureLog(t);
  const response = await middleware(
    new Request(`${ORIGIN}/audit`, { method: 'POST', headers: { accept: HTML, 'user-agent': BROWSER } })
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-middleware-next'), '1');
  assert.equal(response.headers.get('location'), null);
});

test('a POST that prefers markdown reaches the page, not the markdown sibling', async (t) => {
  captureLog(t);
  siblingAnswers('/audit.md', '# Audit\n');

  const response = await middleware(
    new Request(`${ORIGIN}/audit/`, { method: 'POST', headers: { accept: MARKDOWN, 'user-agent': BROWSER } })
  );

  assert.equal(response.headers.get('x-middleware-next'), '1');
  assert.notEqual(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
});

test('a GET and a HEAD to a slash-less path still redirect to the slash form', async (t) => {
  captureLog(t);
  for (const method of ['GET', 'HEAD']) {
    const response = await middleware(new Request(`${ORIGIN}/audit?url=x`, { method, headers: { accept: HTML } }));
    assert.equal(response.status, 308, method);
    assert.equal(response.headers.get('location'), '/audit/?url=x', method);
  }
});

test('a slash-less page asked for as markdown gets the markdown, not the slash redirect', async (t) => {
  captureLog(t);
  siblingAnswers('/about.md');

  const response = await send('/about', { accept: MARKDOWN });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
});

test('a retired URL redirects before negotiation, in the shape it arrived in', async (t) => {
  captureLog(t);
  const cases = [
    ['/builds/steward/', '/projects/steward/'],
    ['/builds.md', '/projects.md'],
    ['/writing/i-turned-on-a-screen-reader/', '/writing/accessibility-and-ai/'],
    ['/writing/i-turned-on-a-screen-reader.md', '/writing/accessibility-and-ai.md'],
  ];
  for (const [path, location] of cases) {
    const response = await send(path, { accept: MARKDOWN });
    assert.equal(response.status, 301, path);
    assert.equal(response.headers.get('location'), location, path);
  }
  assert.deepEqual(await recordedHits(), []);
});

test('an on-demand path with a query redirects to its canonical form before anything is counted', async (t) => {
  captureLog(t);
  const response = await send('/activity?x=1');

  assert.equal(response.status, 308);
  assert.equal(response.headers.get('location'), '/activity/');
  assert.deepEqual(await recordedHits(), []);
});

test('an agent surface passes through, logged and counted as a surface hit', async (t) => {
  const log = captureLog(t);
  const response = await send('/agents.md', { accept: '' });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-middleware-next'), '1');
  assert.equal(await response.text(), '');
  assert.deepEqual(await recordedHits(), [{ event: 'surface', family: 'gptbot', path: '/agents.md' }]);
  assert.ok(loggedLines(log).includes(`[agent-surface] path="/agents.md" ua=${JSON.stringify(GPTBOT)} accept=""`));
});

test('an ordinary page served to a crawler is counted as a page hit; served to a browser it is not', async (t) => {
  captureLog(t);
  const crawled = await send('/about/');
  assert.equal(crawled.headers.get('x-middleware-next'), '1');
  assert.deepEqual(await recordedHits(), [{ event: 'page', family: 'gptbot', path: '/about' }]);

  edges.storeCalls = [];
  const browsed = await send('/about/', { ua: BROWSER });
  assert.equal(browsed.headers.get('x-middleware-next'), '1');
  assert.deepEqual(await recordedHits(), []);
});

test('a store that rejects, a store that never answers and a waitUntil that throws all leave the response intact', async (t) => {
  captureLog(t);
  const failures = {
    rejects: () => {
      edges.answerStore = () => Promise.reject(new Error('store down'));
    },
    hangs: () => {
      edges.answerStore = () => new Promise(() => {});
    },
    'waitUntil throws': () => {
      edges.keepAlive = () => {
        throw new Error('platform');
      };
    },
  };
  for (const [name, fail] of Object.entries(failures)) {
    fail();
    siblingAnswers('/writing/hello-world.md', '# Hello\n');
    const surface = await send('/agents.md', { accept: '' });
    assert.equal(surface.headers.get('x-middleware-next'), '1', name);
    const markdown = await send('/writing/hello-world/', { accept: MARKDOWN });
    assert.equal(markdown.status, 200, name);
    assert.equal(await markdown.text(), '# Hello\n', name);
    const page = await send('/about/');
    assert.equal(page.headers.get('x-middleware-next'), '1', name);
  }
});

test('a signed request answers at once while its key directory never does', async (t) => {
  captureLog(t);
  let asked = false;
  edges.route('https://signer.test/.well-known/http-message-signatures-directory', () => {
    asked = true;
    return new Promise(() => {});
  });
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const { kty, crv, x, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const url = `${ORIGIN}/agents.md`;
  const agent = '"https://signer.test"';
  const now = new Date();
  const fields = await sign(new Request(url, { headers: { 'Signature-Agent': agent } }), {
    signer: await signerFromJWK({ kty, crv, x, d }),
    label: 'sig1',
    created: now,
    expires: new Date(now.getTime() + 300_000),
    additionalComponents: ['@path'],
  });

  const response = await send('/agents.md', {
    accept: '',
    headers: { 'Signature-Agent': agent, 'Signature-Input': fields.signatureInput, Signature: fields.signature },
  });

  assert.equal(response.headers.get('x-middleware-next'), '1');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(asked, 'the directory was asked for, so verification did start');
  assert.deepEqual(edges.storeCalls, [], 'the count waits for verification, and the response did not');
});
