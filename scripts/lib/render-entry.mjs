import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const RENDER_CONFIG = '.vercel/output/functions/_render.func/.vc-config.json';

/**
 * @param {string} root
 * @returns {string}
 */
export function renderEntryPath(root) {
  const config = join(root, RENDER_CONFIG);
  let handler;
  try {
    handler = JSON.parse(readFileSync(config, 'utf8')).handler;
  } catch (error) {
    throw new Error(`cannot read the render function config at ${config}`, { cause: error });
  }
  if (typeof handler !== 'string' || !handler) throw new Error(`no "handler" in ${config}`);
  const entry = join(dirname(config), handler);
  if (!existsSync(entry)) throw new Error(`the render entry is missing: ${entry}`);
  return entry;
}
