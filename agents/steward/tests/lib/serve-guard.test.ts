import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serveStatic, type StaticServer } from '../../src/lib/serve.js';

let tmp: string;
let server: StaticServer;
let linksWork = false;

function request(target: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(server.port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => (raw += chunk));
    socket.on('error', reject);
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error(`no response for ${target}`));
    });
    socket.on('end', () => {
      const [head, ...rest] = raw.split('\r\n\r\n');
      const type = /^content-type: (.*)$/im.exec(head)?.[1]?.trim() ?? '';
      resolve({ status: Number(head.split(' ')[1]), type, body: rest.join('\r\n\r\n') });
    });
  });
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-guard-'));
  const root = path.join(tmp, 'site');
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'site-evil'));
  fs.writeFileSync(path.join(root, 'index.html'), '<p>home</p>');
  fs.writeFileSync(path.join(root, 'style.css'), 'a{}');
  fs.writeFileSync(path.join(root, 'docs', 'index.html'), '<p>docs</p>');
  fs.writeFileSync(path.join(root, 'about.html'), '<p>about</p>');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside');
  fs.writeFileSync(path.join(tmp, 'site.html'), 'beside');
  fs.writeFileSync(path.join(tmp, 'site-evil', 's.txt'), 'sibling');
  try {
    fs.symlinkSync(path.join(tmp, 'site-evil'), path.join(root, 'dirlink'), 'junction');
    fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(root, 'filelink.txt'), 'file');
    fs.symlinkSync(path.join(root, 'style.css'), path.join(root, 'inner.css'), 'file');
    linksWork = true;
  } catch {
    linksWork = false;
  }
  server = await serveStatic(path.join(tmp, 'site'));
});

after(async () => {
  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a good path keeps its status, content type and body', async () => {
  assert.deepEqual(await request('/'), { status: 200, type: 'text/html; charset=utf-8', body: '<p>home</p>' });
  assert.deepEqual(await request('/style.css?v=1'), { status: 200, type: 'text/css; charset=utf-8', body: 'a{}' });
  assert.equal((await request('/docs/')).body, '<p>docs</p>');
  assert.equal((await request('/about')).body, '<p>about</p>');
  assert.equal((await request('/missing')).status, 404);
});

for (const target of [
  '/../secret.txt',
  '/%2e%2e/secret.txt',
  '/..%2fsecret.txt',
  '/..%5c..%5csecret.txt',
  '/docs/../../secret.txt',
  '/../site-evil/s.txt',
  '/%2e%2e/site-evil/s.txt',
  '/%00',
  '/index.html%00',
  '/C:/Windows/win.ini',
]) {
  test(`a path outside the root is refused: ${target}`, async () => {
    const res = await request(target);
    assert.equal(res.status, 404);
    assert.doesNotMatch(res.body, /outside|sibling|beside/);
  });
}

test('a file named like the root with .html beside it is not served', async () => {
  const res = await request('/');
  assert.equal(res.body, '<p>home</p>');
  fs.rmSync(path.join(tmp, 'site', 'index.html'));
  try {
    assert.equal((await request('/')).status, 404);
  } finally {
    fs.writeFileSync(path.join(tmp, 'site', 'index.html'), '<p>home</p>');
  }
});

for (const target of ['/%', '/%E0%A4%A', '/ok%zz']) {
  test(`a path that cannot be decoded gets 400 and the next request is served: ${target}`, async () => {
    assert.equal((await request(target)).status, 400);
    assert.equal((await request('/')).status, 200);
  });
}

test('a link out of the root is refused (skips when links cannot be made)', async (t) => {
  if (!linksWork) return t.skip('links cannot be created on this platform');
  assert.equal((await request('/dirlink/s.txt')).status, 404);
  assert.equal((await request('/filelink.txt')).status, 404);
});

test('a link inside the root is still served (skips when links cannot be made)', async (t) => {
  if (!linksWork) return t.skip('links cannot be created on this platform');
  const res = await request('/inner.css');
  assert.equal(res.status, 200);
  assert.equal(res.type, 'text/css; charset=utf-8');
  assert.equal(res.body, 'a{}');
});
