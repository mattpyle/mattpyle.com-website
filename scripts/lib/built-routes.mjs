import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { ON_DEMAND_PAGES } from '../../src/data/sitemap-lastmod.mjs';
import { DIST } from './output-roots.mjs';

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
