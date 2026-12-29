import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { freePort, listening, stopped } from '../helpers/preview-server.mjs';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET',
  'access-control-allow-headers': 'Content-Type, If-None-Match',
  'access-control-expose-headers': 'ETag',
};

const CARD_HEADERS = {
  'content-type': 'application/mcp-server-card+json; charset=utf-8',
  'cache-control': 'public, max-age=3600',
  ...CORS,
};

const EXPECTED = {
  '/.well-known/ard.json': {
    'content-type': 'application/ard+json; charset=utf-8',
    'cache-control': 'public, max-age=3600',
    'access-control-allow-origin': '*',
  },
  '/.well-known/ai-catalog.json': {
    'content-type': 'application/ai-catalog+json; charset=utf-8',
    'cache-control': 'public, max-age=3600',
    'access-control-allow-origin': '*',
  },
  '/mcp/server-card': CARD_HEADERS,
  '/.well-known/mcp/server-card.json': CARD_HEADERS,
  '/.well-known/http-message-signatures-directory': {
    'content-type': 'application/http-message-signatures-directory+json',
  },
  '/.well-known/signature-agent-card': { 'content-type': 'application/json; charset=utf-8' },
  '/.well-known/argus/http-message-signatures-directory': {
    'content-type': 'application/http-message-signatures-directory+json',
  },
  '/.well-known/argus/signature-agent-card': { 'content-type': 'application/json; charset=utf-8' },
};

let folder;
let server;
let origin;

before(async () => {
  folder = mkdtempSync(join(tmpdir(), 'discovery-headers-'));
  for (const path of ['.well-known/ard.json', 'mcp/server-card']) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    copyFileSync(join(REPO, 'public', path), join(folder, path));
  }
  mkdirSync(join(folder, '.well-known/argus'));
  for (const name of [
    'ai-catalog.json',
    'http-message-signatures-directory',
    'signature-agent-card',
    'argus/http-message-signatures-directory',
    'argus/signature-agent-card',
  ]) {
    writeFileSync(join(folder, '.well-known', name), '{}');
  }

  const port = await freePort();
  server = spawn(process.execPath, [join(REPO, 'scripts/serve-built-site.mjs'), '--root', folder, '--port', String(port)], {
    cwd: folder,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await listening(server);
  origin = `http://127.0.0.1:${port}`;
});

after(async () => {
  await stopped(server);
  rmSync(folder, { recursive: true, force: true });
});

for (const [path, expected] of Object.entries(EXPECTED)) {
  test(`${path} is served with the headers its document names`, async () => {
    const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200);
    const served = Object.fromEntries(Object.keys(expected).map((name) => [name, response.headers.get(name)]));
    assert.deepEqual(served, expected);
  });
}
