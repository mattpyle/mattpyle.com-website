import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { staticPagePaths } from '../../scripts/generate-page-paths.mjs';

export const ROOT = new URL('../../', import.meta.url);
export const read = (path) => readFileSync(fileURLToPath(new URL(path, ROOT)), 'utf8');

/** @param {string} path */
export function canon(path) {
  const bare = path.replace(/[?#].*$/, '').replace(/\/+$/, '');
  return bare === '' ? '/' : bare;
}

export function builtPages() {
  return new Set([...staticPagePaths(), '/changelog'].map(canon));
}

