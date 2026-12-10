import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CI_PORT = 4321;
export const LOCAL_PORT_LOW = 10000;
export const LOCAL_PORT_HIGH = 32767;
export const A11Y_HOST = '127.0.0.1';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * @param {string} root
 * @param {NodeJS.Platform} platform
 */
export function checkoutKey(root, platform = process.platform) {
  if (platform === 'win32') return win32.resolve(root).replace(/\\+$/, '').toLowerCase();
  return posix.resolve(root).replace(/\/+$/, '');
}

/**
 * @param {{ ci?: boolean, root?: string, platform?: NodeJS.Platform }} [options]
 */
export function a11yPort({ ci = Boolean(process.env.CI), root = REPO_ROOT, platform = process.platform } = {}) {
  if (ci) return CI_PORT;
  const digest = createHash('sha256').update(checkoutKey(root, platform)).digest();
  const span = LOCAL_PORT_HIGH - LOCAL_PORT_LOW + 1;
  return LOCAL_PORT_LOW + (digest.readUInt32BE(0) % span);
}

/**
 * @param {number} port
 * @param {string} [host]
 * @returns {Promise<string | null>}
 */
export function bindRefusal(port, host = A11Y_HOST) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', (/** @type {NodeJS.ErrnoException} */ error) => {
      done(error.code === 'EADDRINUSE' ? null : error.code ?? error.message);
    });
    probe.listen(port, host, () => probe.close(() => done(null)));
  });
}

/**
 * @param {number} port
 * @param {string} reason
 */
export function unbindableMessage(port, reason) {
  return [
    `a11y: this checkout cannot listen on ${A11Y_HOST}:${port} (${reason}).`,
    `The port is derived from the checkout path (${LOCAL_PORT_LOW} to ${LOCAL_PORT_HIGH}), so every run here picks it again.`,
    'On Windows, Hyper-V and WSL reserve port ranges: `netsh int ipv4 show excludedportrange protocol=tcp` lists them.',
    'Run the suite from a checkout at another path, or free the range.',
  ].join('\n');
}

export async function assertA11yPortBindable() {
  if (process.env.CI) return;
  const port = a11yPort();
  const reason = await bindRefusal(port);
  if (reason) {
    console.error(unbindableMessage(port, reason));
    process.exit(1);
  }
}
