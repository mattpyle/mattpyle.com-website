import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Fetcher } from 'lighthouse/core/gather/fetcher.js';
import { defaultRunners } from '../../src/lib/agent-audit/deep.js';
import { withSignedLighthouseFetches } from '../../src/lib/lighthouse-signed-fetch.js';
import { generateSigningKey, signerFromJwk } from '../../src/lib/agent-audit/request-signing.js';

type Command = { method: string; params: any };

function fakeSession(answer: { status: number; body: string; headers?: Record<string, string>; success?: boolean }): { session: any; sent: Command[] } {
  const sent: Command[] = [];
  const session = {
    async sendCommand(method: string, params: any) {
      sent.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
      if (method === 'Network.loadNetworkResource') {
        return { resource: { success: answer.success ?? true, stream: 'handle-1', httpStatusCode: answer.status, headers: answer.headers ?? {} } };
      }
      if (method === 'IO.read') return { data: answer.body, eof: true, base64Encoded: false };
      throw new Error(`unexpected ${method}`);
    },
  };
  return { session, sent };
}

const signer = signerFromJwk(generateSigningKey().privateJwk);
const signing = { signer, origin: 'https://site.example' };

test('the installed Lighthouse still has the Fetcher methods the replacement relies on, with the shape it returns', async () => {
  const proto = Fetcher.prototype as unknown as Record<string, unknown>;
  for (const name of ['fetchResource', '_fetchResourceOverProtocol', '_wrapWithTimeout', '_normalizeHeaders']) {
    assert.equal(typeof proto[name], 'function', name);
  }
  const { session } = fakeSession({ status: 200, body: 'abc', headers: { 'Content-Type': 'text/plain' } });
  const result = await new Fetcher(session).fetchResource('https://site.example/robots.txt');
  assert.deepEqual(result, { status: 200, content: 'abc', headers: { 'content-type': 'text/plain' } });
  const missing = await new Fetcher(fakeSession({ status: 404, body: '', headers: { 'X-A': 'b' } }).session).fetchResource('https://site.example/x');
  assert.deepEqual(missing, { status: 404, content: null, headers: { 'x-a': 'b' } });
});

test('inside a signed run, a fetch of the audited origin is signed and returns the shape Lighthouse returns', async () => {
  const { session, sent } = fakeSession({ status: 500, body: 'unused' });
  const seen: Request[] = [];
  const base = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return new Response('# llms', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }) as typeof fetch;
  const result = await withSignedLighthouseFetches(signing, () => new Fetcher(session).fetchResource('https://site.example/llms.txt'), base);

  assert.deepEqual(result, { status: 200, content: '# llms', headers: { 'content-type': 'text/plain' } });
  assert.deepEqual(sent, [], 'the protocol fetch was not used');
  assert.equal(seen.length, 1);
  assert.match(seen[0].headers.get('signature-input') ?? '', /^sig1=\("@method" "@authority" "@path" "signature-agent";key="sig1"\)/);
  assert.match(seen[0].headers.get('user-agent') ?? '', /^steward-audit\//);
});

test('a failed or non-200 answer has the same shape as the protocol fetch gives', async () => {
  const answer = (status: number) => (async () => new Response('gone', { status, headers: { 'X-A': 'b', 'Content-Type': 'text/plain' } })) as typeof fetch;
  const { session } = fakeSession({ status: 200, body: '' });
  assert.deepEqual(
    await withSignedLighthouseFetches(signing, () => new Fetcher(session).fetchResource('https://site.example/x'), answer(404)),
    { status: 404, content: null, headers: { 'x-a': 'b', 'content-type': 'text/plain' } },
  );
  const refused = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.deepEqual(
    await withSignedLighthouseFetches(signing, () => new Fetcher(session).fetchResource('https://site.example/x'), refused),
    { status: null, content: null, headers: null },
  );
});

test('a redirect to another origin, and a chain past the limit, are left to the protocol fetch', async () => {
  const away = (async () => new Response(null, { status: 302, headers: { location: 'https://third.example/robots.txt' } })) as typeof fetch;
  const { session, sent } = fakeSession({ status: 200, body: 'by protocol', headers: { 'Content-Type': 'text/plain' } });
  const result = await withSignedLighthouseFetches(signing, () => new Fetcher(session).fetchResource('https://site.example/robots.txt'), away);
  assert.deepEqual(result, { status: 200, content: 'by protocol', headers: { 'content-type': 'text/plain' } });
  assert.equal(sent.some(({ method }) => method === 'Network.loadNetworkResource'), true);

  const loop = (async () => new Response(null, { status: 302, headers: { location: '/again' } })) as typeof fetch;
  const looped = fakeSession({ status: 200, body: 'looped' });
  const viaProtocol = await withSignedLighthouseFetches(signing, () => new Fetcher(looped.session).fetchResource('https://site.example/robots.txt'), loop);
  assert.equal(viaProtocol.content, 'looped');
});

test('a fetch that outlasts the timeout fails as the protocol fetch does', async () => {
  const { session } = fakeSession({ status: 200, body: '' });
  const never = (async (_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
  await assert.rejects(
    withSignedLighthouseFetches(signing, () => new Fetcher(session).fetchResource('https://site.example/x', { timeout: 50 }), never),
    /Timed out fetching resource/,
  );
});

test('another origin, and any call outside a signed run, use the protocol fetch unchanged', async () => {
  const base = (async () => {
    throw new Error('the signed fetch must not run');
  }) as typeof fetch;
  const other = fakeSession({ status: 200, body: 'o' });
  const viaOther = await withSignedLighthouseFetches(signing, () => new Fetcher(other.session).fetchResource('https://third.example/robots.txt'), base);
  assert.equal(viaOther.content, 'o');
  assert.equal(other.sent.some(({ method }) => method === 'Network.loadNetworkResource'), true);

  const outside = fakeSession({ status: 200, body: 'p' });
  const viaProtocol = await new Fetcher(outside.session).fetchResource('https://site.example/robots.txt');
  assert.equal(viaProtocol.content, 'p');
  assert.equal(outside.sent.some(({ method }) => method === 'Network.loadNetworkResource'), true);
});

test("the deep tier's Lighthouse run is never asked to sign or to replace the fetcher", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const runners = defaultRunners(async () => ({
    runLighthouse: async (_url: string, _signal: AbortSignal, opts: Record<string, unknown> = {}) => {
      seen.push(opts);
      return {};
    },
    runAxe: async () => ({ violations: [], raw: [] }),
  }) as never);
  await runners.lighthouse('https://other.example/', 10_000, { chromeFlags: ['--proxy-server=x'], chromeOptions: [] } as never);
  assert.equal(seen.length, 1);
  assert.equal('signing' in seen[0], false);
});
