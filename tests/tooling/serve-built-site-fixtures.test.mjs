import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/serve-built-site.mjs', import.meta.url));
const VARIABLES = ['AGENT_TRAFFIC_FIXTURE', 'AUDIT_REPORT_FIXTURE'];

// Stands in for the adapter's render function and answers with what the server process holds.
const STUB_RENDERER = `export default {
  fetch: () => Response.json(Object.fromEntries(${JSON.stringify(VARIABLES)}.map((name) => [name, process.env[name] ?? null]))),
};
`;

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

function listening(server) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`the server did not start: ${output}`)), 20_000);
    const read = (chunk) => {
      output += chunk;
      if (output.includes('on http://')) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout.on('data', read);
    server.stderr.on('data', read);
    server.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the server exited with ${code}: ${output}`));
    });
  });
}

/** What the render function sees in a server started with these arguments and variables. */
async function seenByRenderer(flags, variables = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'serve-fixtures-'));
  let server;
  try {
    const entry = join(folder, '.vercel/output/functions/_render.func');
    mkdirSync(entry, { recursive: true });
    mkdirSync(join(folder, 'dist/client'), { recursive: true });
    writeFileSync(join(entry, '.vc-config.json'), '{"handler":"entry.mjs"}');
    writeFileSync(join(entry, 'entry.mjs'), STUB_RENDERER);

    const env = { ...process.env };
    for (const name of VARIABLES) delete env[name];

    const port = await freePort();
    server = spawn(process.execPath, [SCRIPT, ...flags, '--port', String(port)], {
      cwd: folder,
      env: { ...env, ...variables },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await listening(server);

    const response = await fetch(`http://127.0.0.1:${port}/on-demand`, { signal: AbortSignal.timeout(10_000) });
    return await response.json();
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
    rmSync(folder, { recursive: true, force: true });
  }
}

test('--fixtures sets the traffic fixture, so /activity renders its tables', async () => {
  const seen = await seenByRenderer(['--fixtures']);
  assert.equal(seen.AGENT_TRAFFIC_FIXTURE, '1', 'AGENT_TRAFFIC_FIXTURE');
});

test('--fixtures sets the audit fixture, so /audit renders a report', async () => {
  const seen = await seenByRenderer(['--fixtures']);
  assert.equal(seen.AUDIT_REPORT_FIXTURE, '1', 'AUDIT_REPORT_FIXTURE');
});

test('without --fixtures the server sets neither variable', async () => {
  assert.deepEqual(await seenByRenderer([]), { AGENT_TRAFFIC_FIXTURE: null, AUDIT_REPORT_FIXTURE: null });
});

test('without --fixtures variables set by the caller still reach the pages', async () => {
  const variables = { AGENT_TRAFFIC_FIXTURE: '1', AUDIT_REPORT_FIXTURE: '1' };
  assert.deepEqual(await seenByRenderer([], variables), variables);
});
