import { readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ON_DEMAND_PAGES } from '../../src/data/sitemap-lastmod.mjs';

const root = dirname(fileURLToPath(new URL('../../package.json', import.meta.url)));

export const DIST = join(root, 'dist', 'client');

/** @returns {string[]} */
export function builtRoutes() {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.html')) found.push(full);
    }
  };
  walk(DIST);

  const paths = found.map((file) => {
    const rel = relative(DIST, file).split(sep).join('/');
    return `/${rel.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '')}`;
  });

  return [...new Set([...paths, ...ON_DEMAND_PAGES])].sort();
}
