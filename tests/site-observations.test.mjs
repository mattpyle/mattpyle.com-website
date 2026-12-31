import assert from 'node:assert/strict';
import test from 'node:test';
import middleware, { handleRequest } from '../middleware.ts';
import { createHttpObserver } from '../src/lib/http-observations.mjs';
import { NEGOTIATED_FETCH_HEADER } from '../src/lib/markdown-negotiation.mjs';
import { createWebMcpObserver } from '../src/lib/webmcp-observations.mjs';
import { registerToolsOnce } from '../src/lib/webmcp-tools.mjs';
import { installOfflineEdges } from './helpers/offline-edges.mjs';

const edges = installOfflineEdges();
const origin = 'https://site.test';
export const http = [];
export const web = [];
const index = {
  site: { name: 'PRIVATE' },
  writing: [{ title: 'PRIVATE', tags: [], description: 'PRIVATE' }],
  projects: [],
};

test('observe one external decision without changing headers, body, status or counters', async t => {
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  const observe = createHttpObserver(row => http.push(row));
  edges.route(origin + '/about.md', () => new Response('# PRIVATE'));
  edges.route(origin + '/audit.md', () => new Response(null, { status: 404 }));
  const cases = [
    ['/robots.txt', 'GET', 'robots', 'pass', null, null],
    ['/llms.txt', 'HEAD', 'llms', 'pass', null, null],
    ['/.well-known/PRIVATE', 'GET', 'well_known', 'pass', null, null],
    ['/webmcp/index.json', 'GET', 'webmcp_index', 'pass', null, null],
    ['/about.md', 'GET', 'direct_markdown', 'pass', null, null],
    ['/about/', 'GET', 'page', 'markdown', 200, 200],
    ['/audit/', 'GET', 'page', 'pass', 404, null],
    ['/about', 'GET', 'page', 'redirect', null, 308],
  ];
  for (const [path, method, route, decision, siblingStatus, status] of cases) {
    const request = new Request(origin + path, {
      method, headers: { accept: path.endsWith('/') ? 'text/markdown' : '*/*', 'user-agent': 'GPTBot/1.2 PRIVATE' },
    });
    const count = http.length;
    const plain = await middleware(request);
    await edges.settle();
    const calls = edges.storeCalls.splice(0);
    const observed = await handleRequest(request, observe);
    await edges.settle();
    assert.equal(observed.status, plain.status);
    assert.deepEqual([...observed.headers], [...plain.headers]);
    assert.equal(await observed.text(), await plain.text());
    assert.deepEqual(edges.storeCalls.splice(0), calls);
    assert.equal(http.length, count + 1);
    const row = http.at(-1);
    assert.deepEqual([row.method, row.route, row.decision, row.siblingStatus, row.status], [method, route, decision, siblingStatus, status]);
  }
  await handleRequest(new Request(origin + '/about.md', { headers: { [NEGOTIATED_FETCH_HEADER]: '1' } }), observe);
  await handleRequest(new Request(origin + '/audit/', { method: 'POST' }), observe);
  await edges.settle();
  assert.equal(http.length, cases.length);
  assert.equal(http[0].client, 'claimed_agent');
  assert.equal(http[2].pageRef, null);
  assert.match(http[4].pageRef, /^page-[a-f0-9]{32}$/);
  assert.equal(http[4].pageRef, http[5].pageRef);
  assert.notEqual(http[5].pageRef, http[6].pageRef);
  assert.doesNotMatch(JSON.stringify(http), /PRIVATE|GPTBot|site\.test/i);
});

test('failed sibling fetches and failed observers keep the original result', async t => {
  t.mock.method(console, 'log', () => {});
  const error = new Error('PRIVATE');
  edges.route(origin + '/about.md?PRIVATE', () => { throw error; });
  const request = new Request(origin + '/about/?PRIVATE', { headers: { accept: 'text/markdown' } });
  await assert.rejects(handleRequest(request, createHttpObserver(row => http.push(row))), e => e === error);
  await edges.settle();
  assert.equal(http.at(-1).decision, 'exception');
  assert.doesNotMatch(JSON.stringify(http), /PRIVATE/);
  assert.equal(http.at(-1).pageRef, http[4].pageRef);
  const response = await handleRequest(new Request(origin + '/robots.txt'), createHttpObserver(() => { throw error; }));
  assert.equal(response.headers.get('x-middleware-next'), '1');
  await edges.settle();
});

test('registered read tools share a cached index but record each outcome without arguments', async () => {
  let loads = 0;
  let cached;
  const getIndex = () => (cached ??= Promise.resolve(index).then(value => { loads++; return value; }));
  const tools = new Map();
  const context = { registerTool: tool => tools.set(tool.name, tool.execute) };
  const observe = createWebMcpObserver(row => web.push(row));
  assert.equal(await registerToolsOnce(context, getIndex, observe), true);
  assert.equal(await registerToolsOnce(context, getIndex, observe), false);
  const baseline = new Map();
  await registerToolsOnce({ registerTool: tool => baseline.set(tool.name, tool.execute) }, getIndex);
  for (const [tool, args] of [
    ['describe_site'], ['search_content', { query: 'PRIVATE' }], ['search_content', { query: '   ' }],
    ['search_content', { query: 'no match' }], ['get_recent_writing', { tag: 'absent' }], ['list_related_sites'],
  ]) assert.deepEqual(await tools.get(tool)(args), await baseline.get(tool)(args));
  const error = new Error('PRIVATE');
  await assert.rejects(tools.get('search_content')({ get query() { throw error; } }), e => e === error);
  assert.equal(loads, 1);
  assert.deepEqual(web.map(r => r.outcome), ['success','success','blank','empty','empty','success','exception']);
  assert.equal(web[1].resultBucket, '1');
  assert.equal(new Set(web.map(r => r.documentRef)).size, 1);
  assert.doesNotMatch(JSON.stringify(web), /PRIVATE|no match|absent/);
  const execute = async () => ({});
  for (const name of ['sign_guestbook','set_appearance']) assert.equal(observe(name, execute), execute);
});

test('separate documents get distinct references even with identical results', async () => {
  const refs = [];
  for (let i = 0; i < 2; i++) {
    const observe = createWebMcpObserver(row => refs.push(row.documentRef));
    await observe('describe_site', async () => index.site)();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Set(refs).size, 2);
});

test('stalled or rejected observation cannot delay an execution or grow an unbounded queue', async () => {
  let writes = 0;
  const stuck = createWebMcpObserver(() => { writes++; return new Promise(() => {}); });
  const run = async () => index.site;
  for (let i = 0; i < 40; i++) assert.equal(await stuck('describe_site', run)(), index.site);
  assert.equal(writes, 32);
  const fail = createWebMcpObserver(async () => { throw Error('offline'); });
  assert.equal(await fail('describe_site', run)(), index.site);
});
