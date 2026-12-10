import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CI_PORT,
  LOCAL_PORT_HIGH,
  LOCAL_PORT_LOW,
  a11yPort,
  bindRefusal,
  checkoutKey,
  unbindableMessage,
} from '../../scripts/lib/a11y-port.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const OTHER_SCRIPT_PORTS = [4321, 4322, 7233, 8233];
const EPHEMERAL_FLOOR = { linux: 32768, windows: 49152 };

test('CI keeps port 4321, whatever the checkout path', () => {
  assert.equal(CI_PORT, 4321);
  assert.equal(a11yPort({ ci: true, root: '/a' }), 4321);
  assert.equal(a11yPort({ ci: true, root: 'C:\\b' }), 4321);
});

test('the local range holds at least 10,000 ports, below both ephemeral ranges and clear of the other scripts', () => {
  assert.ok(LOCAL_PORT_HIGH - LOCAL_PORT_LOW + 1 >= 10_000);
  assert.ok(LOCAL_PORT_HIGH < EPHEMERAL_FLOOR.linux);
  assert.ok(LOCAL_PORT_HIGH < EPHEMERAL_FLOOR.windows);
  for (const port of OTHER_SCRIPT_PORTS) assert.ok(port < LOCAL_PORT_LOW || port > LOCAL_PORT_HIGH, `${port} is in range`);
});

test('a checkout keeps one port across runs, and its port sits in the local range', () => {
  const roots = Array.from({ length: 200 }, (_, index) => `/work/checkout-${index}`);
  for (const root of roots) {
    const port = a11yPort({ ci: false, root, platform: 'linux' });
    assert.equal(a11yPort({ ci: false, root, platform: 'linux' }), port);
    assert.ok(port >= LOCAL_PORT_LOW && port <= LOCAL_PORT_HIGH, `${root} got ${port}`);
  }
  assert.ok(new Set(roots.map((root) => a11yPort({ ci: false, root, platform: 'linux' }))).size > 190);
});

test('two worktrees of one repository get different ports, on either path flavour', () => {
  const pairs = {
    win32: ['C:\\Users\\dev\\site', 'C:\\Users\\dev\\site\\.claude\\worktrees\\frosty-bohr'],
    linux: ['/home/dev/site', '/home/dev/site/.claude/worktrees/frosty-bohr'],
  };
  for (const [platform, [main, tree]] of Object.entries(pairs)) {
    assert.notEqual(checkoutKey(main, platform), checkoutKey(tree, platform), platform);
    assert.notEqual(a11yPort({ ci: false, root: main, platform }), a11yPort({ ci: false, root: tree, platform }), platform);
  }
});

test('the platform, not the host, chooses how a path is normalised', () => {
  assert.equal(checkoutKey('C:\\Users\\dev\\site', 'win32'), 'c:\\users\\dev\\site');
  assert.equal(checkoutKey('c:/users/dev/site/', 'win32'), 'c:\\users\\dev\\site');
  assert.equal(checkoutKey('/home/dev/Site/', 'linux'), '/home/dev/Site');
  assert.notEqual(checkoutKey('/home/dev/Site', 'linux'), checkoutKey('/home/dev/site', 'linux'));
});

test('on Windows, case, slash direction and a trailing separator do not move the port', () => {
  const port = a11yPort({ ci: false, root: 'C:\\Users\\dev\\site', platform: 'win32' });
  assert.equal(a11yPort({ ci: false, root: 'c:/users/dev/site/', platform: 'win32' }), port);
});

test('this checkout resolves to its own repository root', () => {
  assert.equal(a11yPort({ ci: false }), a11yPort({ ci: false, root: REPO }));
});

test('a port another listener holds is no bind refusal, so the build-stamp check decides', async () => {
  const holder = createServer();
  await new Promise((done) => holder.listen(0, '127.0.0.1', done));
  const { port } = holder.address();
  try {
    assert.equal(await bindRefusal(port), null);
  } finally {
    await new Promise((done) => holder.close(done));
  }
  assert.equal(await bindRefusal(port), null);
});

test('an unbindable port fails with a message that names the port and says it comes from the path', () => {
  const message = unbindableMessage(23456, 'EACCES');
  assert.match(message, /127\.0\.0\.1:23456 \(EACCES\)/);
  assert.match(message, /derived from the checkout path/);
  assert.match(message, /excludedportrange/);
});

test('the Playwright config, the runners and the global setup all take the port from the helper', () => {
  const config = read('playwright.config.ts');
  assert.match(config, /const PORT = a11yPort\(\);/);
  assert.doesNotMatch(config, /4321/);
  assert.match(read('scripts/run-a11y.mjs'), /await assertA11yPortBindable\(\);/);
  assert.match(read('scripts/update-golden.mjs'), /await assertA11yPortBindable\(\);/);
  const setup = read('tests/a11y/global-setup.ts');
  assert.doesNotMatch(setup, /4321/);
  assert.match(setup, /derived from this checkout's path, and another checkout's server may hold it/);
});
